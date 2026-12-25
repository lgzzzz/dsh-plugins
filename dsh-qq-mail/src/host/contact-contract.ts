/**
 * 联系人服务调用契约：HTTP 路由、邮件工具与测试都只面向 `ContactOperations` 编程。
 *
 * 所有方法失败时抛出 `EmailError`：
 * - 未配置账户：`NOT_CONFIGURED`（400）
 * - 参数非法 / 非法联系人 id：`INVALID_INPUT`（400）
 * - 联系人不存在：`CONTACT_NOT_FOUND`（404）
 * - etag 冲突 / CardDAV 412：`CONTACT_CONFLICT`（409）
 * - CardDAV 认证失败、网络/超时、响应过大、XML/vCard 无法解析：`CONTACTS_UNAVAILABLE`（502）
 */

import type {
  ContactDeleteInput,
  ContactDeleteResult,
  ContactInput,
  ContactListQuery,
  ContactListResult,
  ContactRecord,
  ContactUpdateInput,
} from '../protocol.ts'

/** 每次联系人调用可选的取消信号（HTTP / 工具可忽略）。 */
export interface ContactCallOptions {
  readonly signal?: AbortSignal | undefined
}

/** 联系人应用的全部操作；一次调用完成一次 CardDAV 发现与读写，不缓存联系人数据。 */
export interface ContactOperations {
  /** 列出 / 搜索联系人（大小写不敏感匹配姓名、邮箱、电话、公司、职位、备注）。 */
  listContacts(query: ContactListQuery, options?: ContactCallOptions): Promise<ContactListResult>
  /** 按不透明 id 读取一个联系人。 */
  getContact(id: string, options?: ContactCallOptions): Promise<ContactRecord>
  /** 新建联系人；`name` 必填，返回服务器回读后的记录（含 id 与 etag）。 */
  createContact(input: ContactInput, options?: ContactCallOptions): Promise<ContactRecord>
  /** 部分更新联系人：省略/undefined 不改，空串/[] 清空；`name` 如提供不得为空。 */
  updateContact(input: ContactUpdateInput, options?: ContactCallOptions): Promise<ContactRecord>
  /** 按 id 删除联系人；可带 etag 作为 If-Match 条件。 */
  deleteContact(input: ContactDeleteInput, options?: ContactCallOptions): Promise<ContactDeleteResult>
}
