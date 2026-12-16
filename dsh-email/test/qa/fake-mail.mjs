/**
 * 假 `MailOperations`：记录每个方法的调用，供 QA 验证工具 / HTTP 端点确实走同一套
 * 服务方法、参数校验正确、响应形状符合 protocol.ts。
 *
 * `createFakeMail()` 的每个方法都会先把 `{ method, args }` 记进 `calls` 再执行
 * `handlers[method]`；测试可以改 `fake.handlers.<method>` 覆盖返回值或抛错。
 */

/** 一条示例邮件详情；文本较长便于截断测试。 */
export function sampleDetail(overrides = {}) {
  return {
    uid: 42,
    folder: 'INBOX',
    subject: '测试邮件主题',
    from: [{ name: '发件人', address: 'sender@qq.com' }],
    to: [{ name: '收件人', address: 'user@qq.com' }],
    cc: [],
    bcc: [],
    replyTo: [],
    date: '2026-12-15T08:00:00.000Z',
    seen: true,
    flagged: false,
    answered: false,
    hasAttachments: true,
    size: 2048,
    messageId: '<msg-42@qq.com>',
    inReplyTo: null,
    references: [],
    text: '正文第一行\n正文第二行',
    html: '<p>正文第一行</p><script>alert(1)</script>',
    attachments: [
      { index: 0, filename: '内联图片.png', contentType: 'image/png', size: 10, inline: true },
      { index: 1, filename: '测试 附件.pdf', contentType: 'application/pdf', size: 20, inline: false },
    ],
    ...overrides,
  }
}

/** 一条示例列表项。 */
export function sampleSummary(overrides = {}) {
  return {
    uid: 42,
    folder: 'INBOX',
    subject: '测试邮件主题',
    from: [{ name: '发件人', address: 'sender@qq.com' }],
    to: [{ name: '收件人', address: 'user@qq.com' }],
    date: '2026-12-15T08:00:00.000Z',
    seen: false,
    flagged: false,
    answered: false,
    hasAttachments: true,
    size: 2048,
    ...overrides,
  }
}

/** 默认的调色板示例：账户、文件夹、草稿、发送结果。 */
export function defaultHandlers() {
  return {
    accountSummary: async () => ({
      configured: true,
      address: 'user@qq.com',
      displayName: '用户',
      authCodeSet: true,
      source: 'credentials',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      smtpHost: 'smtp.qq.com',
      smtpPort: 465,
    }),
    saveAccount: async (input) => ({
      configured: true,
      address: input.address,
      displayName: input.displayName ?? '',
      authCodeSet: input.authCode === undefined || input.authCode === '' ? true : true,
      source: 'credentials',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      smtpHost: 'smtp.qq.com',
      smtpPort: 465,
    }),
    clearAccount: async () => ({
      configured: false,
      address: '',
      displayName: '',
      authCodeSet: false,
      source: 'none',
      imapHost: 'imap.qq.com',
      imapPort: 993,
      smtpHost: 'smtp.qq.com',
      smtpPort: 465,
    }),
    testConnection: async () => ({
      ok: true,
      imap: { ok: true, message: 'IMAP 连接成功' },
      smtp: { ok: true, message: 'SMTP 连接成功' },
    }),
    listFolders: async () => [
      { path: 'INBOX', name: '收件箱', role: 'inbox', delimiter: '/', unread: 2, total: 10 },
      { path: 'Drafts', name: '草稿箱', role: 'drafts', delimiter: '/', unread: 0, total: 1 },
      { path: 'Sent', name: '已发送', role: 'sent', delimiter: '/', unread: 0, total: 5 },
      { path: 'Trash', name: '已删除', role: 'trash', delimiter: '/', unread: 0, total: 0 },
      { path: 'Junk', name: '垃圾邮件', role: 'junk', delimiter: '/', unread: 0, total: 0 },
      { path: 'Archive', name: '归档', role: 'archive', delimiter: '/', unread: 0, total: 0 },
      { path: 'Other', name: '其它', role: 'other', delimiter: '/', unread: 0, total: 0 },
    ],
    listMessages: async (query) => ({
      folder: query.folder ?? 'INBOX',
      total: 10,
      matched: 10,
      offset: query.offset ?? 0,
      limit: query.limit ?? 25,
      messages: [sampleSummary()],
    }),
    readMessage: async (folder, uid, options) => sampleDetail({ folder, uid, seen: options?.markSeen === false ? false : true }),
    readAttachment: async () => ({
      filename: '测试 附件.pdf',
      contentType: 'application/pdf',
      content: Buffer.from('%PDF-1.4 fake attachment'),
    }),
    readDraft: async (folder, uid) => ({
      draftUid: uid,
      folder,
      to: 'user@qq.com',
      cc: '',
      bcc: '',
      subject: '草稿主题',
      text: '草稿正文',
      attachments: [
        { filename: '测试 附件.pdf', contentType: 'application/pdf', dataBase64: Buffer.from('%PDF-1.4 fake attachment').toString('base64') },
      ],
      inReplyTo: null,
      references: [],
    }),
    prepareReply: async (input) => ({
      to: 'sender@qq.com',
      cc: input.mode === 'replyAll' ? 'other@qq.com' : '',
      bcc: '',
      subject: input.mode === 'forward' ? 'Fwd: 测试邮件主题' : 'Re: 测试邮件主题',
      text: '\n\n--- 原始邮件 ---\n> 正文第一行',
      inReplyTo: '<msg-42@qq.com>',
      references: ['<msg-42@qq.com>'],
      source: { folder: input.folder, uid: input.uid, messageId: '<msg-42@qq.com>' },
      attachments: input.attachments ?? [],
    }),
    createReplyDraft: async (input) => ({
      uid: 100,
      folder: 'Drafts',
      replacedUid: input.draftUid ?? null,
      warnings: [],
    }),
    saveDraft: async (input) => ({
      uid: 101,
      folder: 'Drafts',
      replacedUid: input.draftUid ?? null,
      warnings: [],
    }),
    send: async (input) => ({
      messageId: '<sent-1@qq.com>',
      accepted: ['sender@qq.com'],
      rejected: [],
      response: '250 OK',
      savedToSent: true,
      sentFolder: 'Sent',
      draftDeleted: input.draftUid !== undefined,
      warnings: [],
    }),
    updateMessage: async (input) => ({
      action: input.action,
      folder: input.targetFolder ?? input.folder,
      uid: input.uid,
      movedTo: input.action === 'move' ? (input.targetFolder ?? null) : input.action === 'delete' ? 'Trash' : null,
      deleted: input.action === 'delete',
    }),
    close: async () => {},
  }
}

/**
 * 建一个假 `MailOperations`。
 * @param options - `handlers` 覆盖部分方法的实现。
 */
export function createFakeMail(options = {}) {
  const calls = []
  const handlers = { ...defaultHandlers(), ...(options.handlers ?? {}) }
  const fake = { calls, handlers }
  for (const method of Object.keys(handlers)) {
    fake[method] = async (...args) => {
      calls.push({ method, args })
      if (typeof handlers[method] !== 'function') throw new Error(`fake MailOperations 没实现 ${method}`)
      return await handlers[method](...args)
    }
  }
  fake.callsOf = (method) => calls.filter((call) => call.method === method)
  fake.reset = () => {
    calls.length = 0
  }
  fake.lastCall = (method) => {
    const list = fake.callsOf(method)
    return list[list.length - 1]
  }
  return fake
}

/** 一条示例联系人记录（字段与 ContactRecord 一致）。 */
export function sampleContact(overrides = {}) {
  return {
    id: 'contact-1',
    name: '张三',
    firstName: '三',
    lastName: '张',
    emails: ['zhangsan@example.com'],
    phones: ['13800000000'],
    company: '示例公司',
    title: '工程师',
    note: '备注',
    birthday: '1990-01-01',
    etag: '"etag-1"',
    ...overrides,
  }
}

/** 假 `ContactOperations` 的默认处理器。 */
export function defaultContactHandlers() {
  return {
    listContacts: async (query) => ({
      contacts: [sampleContact()],
      total: 1,
      offset: query?.offset ?? 0,
      limit: query?.limit ?? 100,
      hasMore: false,
    }),
    getContact: async (id) => sampleContact({ id }),
    createContact: async (input) => ({
      ...sampleContact(),
      ...input,
      id: 'contact-new',
      etag: '"etag-new"',
    }),
    updateContact: async (input) => ({
      ...sampleContact(),
      ...input,
      etag: '"etag-2"',
    }),
    deleteContact: async (input) => ({ id: input.id }),
  }
}

/**
 * 建一个假 `ContactOperations`：每个方法先记录 `{ method, args }` 再执行处理器。
 * @param options - `handlers` 覆盖部分方法的实现。
 */
export function createFakeContacts(options = {}) {
  const calls = []
  const handlers = { ...defaultContactHandlers(), ...(options.handlers ?? {}) }
  const fake = { calls, handlers }
  for (const method of Object.keys(handlers)) {
    fake[method] = async (...args) => {
      calls.push({ method, args })
      if (typeof handlers[method] !== 'function') throw new Error(`fake ContactOperations 没实现 ${method}`)
      return await handlers[method](...args)
    }
  }
  fake.callsOf = (method) => calls.filter((call) => call.method === method)
  fake.reset = () => {
    calls.length = 0
  }
  fake.lastCall = (method) => {
    const list = fake.callsOf(method)
    return list[list.length - 1]
  }
  return fake
}
