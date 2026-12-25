/**
 * 给模型用的 5 个联系人工具（列表 / 读取 / 新建 / 更新 / 删除）。
 *
 * 与邮件工具一样：只做参数校验与结构化 JSON 渲染，全部读写委托给注入的
 * `ContactOperations`（与面板 `/email-api/contacts*` 共用同一套 CardDAV 实现），
 * 并且全部经 `email` 技能门控（不提供直接注册进 `ctx.tools` 的旁路）。
 * schema 手写内联、`additionalProperties: false`；范围校验在 execute 里完成。
 * 读工具并发安全，写工具非并发安全；增删改前必须由模型先征得用户明确确认（见 skill.ts）。
 *
 * 批量：除无参数的 `email_list_folders` 外，5 个联系人工具都向后兼容地接受可选的
 * `items` 数组（每项字段与单条调用相同）；传 `items` 时返回含逐项结果与成功/失败计数的
 * 批量结果，逐项校验、逐项执行，单项失败不丢失其它项。
 *
 * 审批：只有发送邮件与删除邮件（`email_send` 与 `email_update_message` 的 delete）
 * 需要宿主审批；联系人新建/修改/删除不需要宿主审批（仍须在调用前征得用户明确确认）。
 */

import type { JsonSchemaNode, ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  DEFAULT_CONTACT_PAGE_SIZE,
  MAX_BATCH_ITEMS,
  MAX_CONTACT_PAGE_SIZE,
  isRecord,
  type ContactListQuery,
} from '../protocol.ts'
import type { ContactOperations } from './contact-contract.ts'
import {
  parseContactCreateInput,
  parseContactDeleteInput,
  parseContactUpdateInput,
  validateContactId,
} from './contacts.ts'
import {
  batchItemsSchema,
  parseBatchItems,
  runBatch,
  singleOrBatchOutputSchema,
} from './batch.ts'
import { EmailError } from './errors.ts'

/** 联系人只读工具的协作式超时（毫秒；批量调用最多 50 项共享该预算）。 */
export const CONTACT_READ_TIMEOUT_MS = 120_000
/** 联系人写操作的协作式超时（毫秒；批量调用最多 50 项共享该预算）。 */
export const CONTACT_WRITE_TIMEOUT_MS = 180_000

const BATCH_HINT =
  `支持批量：传 items 数组（每项字段同单条调用，最多 ${MAX_BATCH_ITEMS} 项），逐项顺序执行，`
  + '返回 { total, succeeded, failed, results }（每项含 index、ok 与 value 或 error）。'

export type ContactToolName =
  | 'email_list_contacts'
  | 'email_get_contact'
  | 'email_create_contact'
  | 'email_update_contact'
  | 'email_delete_contact'

/** 联系人工具描述（与注册时一致；测试与文档可直接引用）。 */
export const CONTACT_TOOL_DESCRIPTIONS: Readonly<Record<ContactToolName, string>> = {
  email_list_contacts:
    '列出或搜索 QQ 邮箱联系人（大小写不敏感匹配姓名、邮箱、电话、公司、职位、备注；'
    + '每页默认 100、最多 200，返回 total/offset/limit/hasMore）。只读，不需要审批。'
    + `也支持批量：items 数组（每项同单条查询，最多 ${MAX_BATCH_ITEMS} 项）逐项返回结果与成功/失败计数。`,
  email_get_contact:
    '按联系人 id 读取一个联系人的完整字段（姓名、名、姓、邮箱、电话、公司、职位、生日、备注、etag）。只读，不需要审批。'
    + `支持批量：items 数组（每项 { id }，最多 ${MAX_BATCH_ITEMS} 项）逐项返回结果与成功/失败计数。`,
  email_create_contact:
    '新建 QQ 邮箱联系人（name 必填，可带 firstName/lastName/emails/phones/company/title/note/birthday）。'
    + '写操作，不需要宿主审批；调用前仍须向用户确认联系人内容。'
    + `支持批量：items 数组（每项同单条，最多 ${MAX_BATCH_ITEMS} 项），逐项执行并返回逐项结果与成功/失败计数。`,
  email_update_contact:
    '按 id 部分更新联系人：只传要改的字段，空串或空数组表示清空；可带 etag 防并发冲突。'
    + '写操作，不需要宿主审批；调用前仍须向用户确认修改内容。'
    + `支持批量：items 数组（每项同单条，最多 ${MAX_BATCH_ITEMS} 项），逐项执行并返回逐项结果与成功/失败计数。`,
  email_delete_contact:
    '按 id 删除联系人（可带 etag）；不可撤销。写操作，不需要宿主审批；调用前仍须向用户确认。'
    + `支持批量：items 数组（每项 { id, etag? }，最多 ${MAX_BATCH_ITEMS} 项），逐项执行并返回逐项结果与成功/失败计数。`,
}

function renderJson(_args: unknown, value: unknown): { type: 'text'; text: string }[] {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function outputFor(schema: JsonSchemaNode): { schema: JsonSchemaNode; render: typeof renderJson } {
  return { schema, render: renderJson }
}

const contactRecordSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    id: { type: 'string' },
    name: { type: 'string' },
    firstName: { type: 'string' },
    lastName: { type: 'string' },
    emails: { type: 'array', items: { type: 'string' } },
    phones: { type: 'array', items: { type: 'string' } },
    company: { type: 'string' },
    title: { type: 'string' },
    note: { type: 'string' },
    birthday: { type: 'string' },
    etag: { type: 'string' },
  },
  required: ['id', 'name', 'firstName', 'lastName', 'emails', 'phones', 'company', 'title', 'note', 'birthday', 'etag'],
}
const contactListOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: {
    contacts: { type: 'array', items: contactRecordSchema },
    total: { type: 'integer' },
    offset: { type: 'integer' },
    limit: { type: 'integer' },
    hasMore: { type: 'boolean' },
  },
  required: ['contacts', 'total', 'offset', 'limit', 'hasMore'],
}
const contactDeleteOutputSchema: JsonSchemaNode = {
  type: 'object',
  properties: { id: { type: 'string' } },
  required: ['id'],
}

function argsRecord(args: unknown, tool: string): Record<string, unknown> {
  if (args === undefined || args === null) return {}
  if (!isRecord(args)) throw new EmailError('INVALID_INPUT', `${tool} 的参数必须是对象`)
  return args
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是字符串`)
  return value
}

function requiredString(record: Record<string, unknown>, key: string, hint: string): string {
  const value = optionalString(record, key)
  if (value === undefined || value.trim() === '') {
    throw new EmailError('INVALID_INPUT', `缺少参数 ${key}（${hint}）`)
  }
  return value.trim()
}

function optionalInteger(record: Record<string, unknown>, key: string, min: number): number | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new EmailError('INVALID_INPUT', `参数 ${key} 必须是整数`)
  }
  if (value < min) throw new EmailError('INVALID_INPUT', `参数 ${key} 必须 ≥ ${min}`)
  return value
}

function listQuery(record: Record<string, unknown>): ContactListQuery {
  const queryRaw = optionalString(record, 'query')
  const query = queryRaw === undefined || queryRaw.trim() === '' ? undefined : queryRaw.trim()
  const limitRaw = optionalInteger(record, 'limit', 1)
  if (limitRaw !== undefined && limitRaw > MAX_CONTACT_PAGE_SIZE) {
    throw new EmailError('INVALID_INPUT', `参数 limit 不能超过 ${MAX_CONTACT_PAGE_SIZE}`)
  }
  const limit = limitRaw ?? DEFAULT_CONTACT_PAGE_SIZE
  const offset = optionalInteger(record, 'offset', 0) ?? 0
  return {
    limit,
    offset,
    ...(query === undefined ? {} : { query }),
  }
}

const CONTACT_FIELD_PROPERTIES: Record<string, JsonSchemaNode> = {
  firstName: { type: 'string', description: '名；可空字符串。' },
  lastName: { type: 'string', description: '姓；可空字符串。' },
  emails: { type: 'array', items: { type: 'string' }, description: '邮箱地址列表（最多 20 个；空数组表示清空）。' },
  phones: { type: 'array', items: { type: 'string' }, description: '电话号码列表（最多 20 个；空数组表示清空）。' },
  company: { type: 'string', description: '公司；空字符串表示清空。' },
  title: { type: 'string', description: '职位；空字符串表示清空。' },
  note: { type: 'string', description: '备注（可含换行）；空字符串表示清空。' },
  birthday: { type: 'string', description: '生日（自由文本，如 1990-01-01）；空字符串表示清空。' },
}

const LIST_CONTACT_KEYS = ['query', 'limit', 'offset'] as const
const GET_CONTACT_KEYS = ['id'] as const
const CREATE_CONTACT_KEYS = [
  'name', 'firstName', 'lastName', 'emails', 'phones', 'company', 'title', 'note', 'birthday',
] as const
const UPDATE_CONTACT_KEYS = ['id', 'etag', ...CREATE_CONTACT_KEYS] as const
const DELETE_CONTACT_KEYS = ['id', 'etag'] as const

/** 创建联系人的 JSON Schema 属性。 */
function createContactProperties(): Record<string, JsonSchemaNode> {
  return {
    name: { type: 'string', description: '联系人姓名；必填，不能为空白。' },
    ...CONTACT_FIELD_PROPERTIES,
  }
}

/** 更新联系人的 JSON Schema 属性（部分更新：只传要改的字段）。 */
function updateContactProperties(): Record<string, JsonSchemaNode> {
  return {
    id: { type: 'string', description: '联系人 id（email_list_contacts 返回的 id）。' },
    etag: { type: 'string', description: '可选：读取联系人时得到的 etag；提供时做并发冲突校验。' },
    name: { type: 'string', description: '联系人姓名；提供时不得为空字符串。' },
    ...CONTACT_FIELD_PROPERTIES,
  }
}

function listContactProperties(): Record<string, JsonSchemaNode> {
  return {
    query: { type: 'string', description: '搜索关键字：大小写不敏感匹配姓名、邮箱、电话、公司、职位、备注。' },
    limit: { type: 'integer', description: `每页数量 1–${MAX_CONTACT_PAGE_SIZE}，默认 ${DEFAULT_CONTACT_PAGE_SIZE}。` },
    offset: { type: 'integer', description: '跳过的联系人数量（从 0 开始），默认 0。' },
  }
}

/** 生成 5 个联系人工具定义；调用方负责把它们与邮件工具一起注册进门控注册表。 */
export function createContactToolDefinitions(contacts: ContactOperations): ToolDefinition[] {
  const listProperties = listContactProperties()
  const createProperties = createContactProperties()
  const updateProperties = updateContactProperties()
  const getProperties: Record<string, JsonSchemaNode> = {
    id: { type: 'string', description: '联系人 id（email_list_contacts 返回的 id）。' },
  }
  const deleteProperties: Record<string, JsonSchemaNode> = {
    id: { type: 'string', description: '联系人 id（email_list_contacts 返回的 id）。' },
    etag: { type: 'string', description: '可选：读取联系人时得到的 etag；提供时做并发冲突校验。' },
  }

  const runList = (record: Record<string, unknown>, signal: AbortSignal) =>
    contacts.listContacts(listQuery(record), { signal })
  const runGet = (record: Record<string, unknown>, signal: AbortSignal) => {
    const id = validateContactId(requiredString(record, 'id', '联系人 id'))
    return contacts.getContact(id, { signal })
  }
  const runCreate = (record: Record<string, unknown>, signal: AbortSignal) =>
    contacts.createContact(parseContactCreateInput(record), { signal })
  const runUpdate = (record: Record<string, unknown>, signal: AbortSignal) =>
    contacts.updateContact(parseContactUpdateInput(record), { signal })
  const runDelete = (record: Record<string, unknown>, signal: AbortSignal) =>
    contacts.deleteContact(parseContactDeleteInput(record), { signal })

  const listContacts: ToolDefinition = {
    name: 'email_list_contacts',
    description: CONTACT_TOOL_DESCRIPTIONS.email_list_contacts,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...listProperties,
        items: batchItemsSchema(
          listProperties,
          undefined,
          `批量查询项数组（最多 ${MAX_BATCH_ITEMS} 项；每项同单条查询参数，可省略全部字段）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(contactListOutputSchema)),
    timeoutMs: CONTACT_READ_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const record = argsRecord(args, 'email_list_contacts')
      const items = parseBatchItems(record, 'email_list_contacts', LIST_CONTACT_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => runList(item, exec.signal))
      }
      return runList(record, exec.signal)
    },
  }

  const getContact: ToolDefinition = {
    name: 'email_get_contact',
    description: CONTACT_TOOL_DESCRIPTIONS.email_get_contact,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...getProperties,
        items: batchItemsSchema(
          getProperties,
          GET_CONTACT_KEYS,
          `批量读取项数组（最多 ${MAX_BATCH_ITEMS} 项；每项 { id }）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(contactRecordSchema)),
    timeoutMs: CONTACT_READ_TIMEOUT_MS,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const record = argsRecord(args, 'email_get_contact')
      const items = parseBatchItems(record, 'email_get_contact', GET_CONTACT_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => runGet(item, exec.signal))
      }
      return runGet(record, exec.signal)
    },
  }

  const createContact: ToolDefinition = {
    name: 'email_create_contact',
    description: CONTACT_TOOL_DESCRIPTIONS.email_create_contact,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...createProperties,
        items: batchItemsSchema(
          createProperties,
          ['name'],
          `批量新建项数组（最多 ${MAX_BATCH_ITEMS} 项；每项同单条新建参数）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(contactRecordSchema)),
    timeoutMs: CONTACT_WRITE_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const record = argsRecord(args, 'email_create_contact')
      const items = parseBatchItems(record, 'email_create_contact', CREATE_CONTACT_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => runCreate(item, exec.signal))
      }
      return runCreate(record, exec.signal)
    },
  }

  const updateContact: ToolDefinition = {
    name: 'email_update_contact',
    description: CONTACT_TOOL_DESCRIPTIONS.email_update_contact,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...updateProperties,
        items: batchItemsSchema(
          updateProperties,
          ['id'],
          `批量更新项数组（最多 ${MAX_BATCH_ITEMS} 项；每项同单条部分更新参数）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(contactRecordSchema)),
    timeoutMs: CONTACT_WRITE_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const record = argsRecord(args, 'email_update_contact')
      const items = parseBatchItems(record, 'email_update_contact', UPDATE_CONTACT_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => runUpdate(item, exec.signal))
      }
      return runUpdate(record, exec.signal)
    },
  }

  const deleteContact: ToolDefinition = {
    name: 'email_delete_contact',
    description: CONTACT_TOOL_DESCRIPTIONS.email_delete_contact,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        ...deleteProperties,
        items: batchItemsSchema(
          deleteProperties,
          ['id'],
          `批量删除项数组（最多 ${MAX_BATCH_ITEMS} 项；每项 { id, etag? }）；与单条参数互斥。`,
        ),
      },
    },
    output: outputFor(singleOrBatchOutputSchema(contactDeleteOutputSchema)),
    timeoutMs: CONTACT_WRITE_TIMEOUT_MS,
    isConcurrencySafe: () => false,
    async execute(args, exec) {
      exec.signal.throwIfAborted()
      const record = argsRecord(args, 'email_delete_contact')
      const items = parseBatchItems(record, 'email_delete_contact', DELETE_CONTACT_KEYS)
      if (items !== undefined) {
        return runBatch(items, exec.signal, item => runDelete(item, exec.signal))
      }
      return runDelete(record, exec.signal)
    },
  }

  return [listContacts, getContact, createContact, updateContact, deleteContact]
}
