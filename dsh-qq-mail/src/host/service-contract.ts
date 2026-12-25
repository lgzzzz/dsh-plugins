/**
 * 宿主邮件服务的调用契约：`src/host/mail-service.ts` 实现它，工具与 HTTP 路由只面向它编程，
 * 测试可以注入假实现。所有方法失败时抛出 `EmailError`（见 `errors.ts`）。
 */

import type {
  AccountInput,
  AccountSummary,
  ConnectionTestResult,
  DraftContent,
  DraftInput,
  DraftSaveResult,
  FolderInfo,
  InboxWatchEvent,
  MessageDetail,
  MessageListQuery,
  MessageListResult,
  PreparedReply,
  ReplyInput,
  SendInput,
  SendResult,
  UpdateMessageInput,
  UpdateMessageResult,
} from '../protocol.ts'

/** 下载到内存的附件。 */
export interface AttachmentDownload {
  filename: string
  contentType: string
  content: Buffer
}

/** 邮件应用的全部操作；界面（经 HTTP）与模型工具共用同一套实现。 */
export interface MailOperations {
  /** 当前账户的安全视图（不含授权码）。 */
  accountSummary(): Promise<AccountSummary>
  /** 保存账户设置；返回保存后的安全视图。 */
  saveAccount(input: AccountInput): Promise<AccountSummary>
  /** 删除凭据服务里的账户记录；返回删除后的安全视图。 */
  clearAccount(): Promise<AccountSummary>
  /** 测试 IMAP 与 SMTP 连接；`input` 省略时使用当前已保存 / 环境变量里的账户。 */
  testConnection(input?: AccountInput): Promise<ConnectionTestResult>
  /** 列出文件夹（按固定用途顺序排好，含未读数与总数）。 */
  listFolders(): Promise<FolderInfo[]>
  /** 列出某文件夹的一页邮件（默认最新在前）。 */
  listMessages(query: MessageListQuery): Promise<MessageListResult>
  /** 读取一封邮件；默认把它标记为已读。 */
  readMessage(folder: string, uid: number, options?: { markSeen?: boolean }): Promise<MessageDetail>
  /** 重新拉取该邮件并取出第 `index` 个附件的原始字节。 */
  readAttachment(folder: string, uid: number, index: number): Promise<AttachmentDownload>
  /** 读取草稿箱里的一封草稿，附件带完整 base64 供编辑后重新保存。 */
  readDraft(folder: string, uid: number): Promise<DraftContent>
  /** 预填回复 / 全部回复 / 转发的内容（不保存）。 */
  prepareReply(input: ReplyInput): Promise<PreparedReply>
  /** 保存草稿（新建或替换旧草稿）。 */
  saveDraft(input: DraftInput): Promise<DraftSaveResult>
  /** 发送邮件（带 draftUid 时发送后删除草稿；默认把副本追加到已发送）。 */
  send(input: SendInput): Promise<SendResult>
  /**
   * 标记已读 / 未读、星标、删除（移入垃圾箱）或移动到其它文件夹。
   * 服务器未返回 COPYUID（无 UIDPLUS）时，移动结果的 `uid` 为 0（未知），不冒充旧 UID。
   */
  updateMessage(input: UpdateMessageInput): Promise<UpdateMessageResult>
  /**
   * 订阅 INBOX 新邮件事件（由独立的 IDLE 连接 + 轮询兜底驱动）。
   * 首个订阅者启动 watcher，最后一个退订停止并关闭连接；返回幂等的退订函数。
   */
  watchInbox(listener: (event: InboxWatchEvent) => void): () => void
  /** 插件卸载时关闭 IMAP 连接与 SMTP 连接池（幂等）。 */
  close(): Promise<void>
}
