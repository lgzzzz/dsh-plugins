/**
 * 通讯录的纯逻辑：表单模型与校验、请求体构造、分页合并，以及联系人视图的状态机。
 *
 * 不依赖 React / DOM，也不发请求；浏览器组件与 Node 测试共用。
 */

import { DEFAULT_CONTACT_PAGE_SIZE } from '../protocol.ts'
import type {
  ContactDeleteInput,
  ContactInput,
  ContactListQuery,
  ContactListResult,
  ContactRecord,
  ContactUpdateInput,
} from '../protocol.ts'
import { isEmailAddress } from './format.ts'
import type { LocaleKey } from './locale.ts'

/** 联系人列表每页条数（取协议默认值 100）。 */
export const CONTACT_PAGE_LIMIT = DEFAULT_CONTACT_PAGE_SIZE

/**
 * 与服务端 `src/host/contacts.ts` 的字段上限保持一致（客户端不 import 宿主模块）：
 * name 200、company/title 200、birthday 100、note 5000、
 * 单个 email 320、单个 phone 60、emails/phones 各最多 20 个。
 * 宿主仍保留 firstName / lastName（上限 100）；详情表单已不再展示这两个字段，
 * 编辑已有联系人时原样透传，这里保留上限常量供兼容参考。
 */
export const MAX_CONTACT_NAME_LENGTH = 200
export const MAX_CONTACT_FIRST_NAME_LENGTH = 100
export const MAX_CONTACT_LAST_NAME_LENGTH = 100
export const MAX_CONTACT_COMPANY_LENGTH = 200
export const MAX_CONTACT_TITLE_LENGTH = 200
export const MAX_CONTACT_BIRTHDAY_LENGTH = 100
export const MAX_CONTACT_NOTE_LENGTH = 5_000
export const MAX_CONTACT_EMAILS = 20
export const MAX_CONTACT_EMAIL_LENGTH = 320
export const MAX_CONTACT_PHONES = 20
export const MAX_CONTACT_PHONE_LENGTH = 60

/**
 * 联系人编辑表单：只包含详情页可编辑的字段（姓名 / 邮箱 / 电话 / 公司 / 职位 / 生日 / 备注）。
 * 邮箱 / 电话用多行文本编辑，提交时再拆分；名 / 姓不再出现在表单中，更新时从原记录透传。
 */
export interface ContactForm {
  name: string
  emailsText: string
  phonesText: string
  company: string
  title: string
  note: string
  birthday: string
}

/** 表单字段名。 */
export type ContactFormField = keyof ContactForm

/** 表单字段级错误（值为词条键，由界面用当前语言翻译）。 */
export type ContactFormErrors = Partial<Record<ContactFormField, LocaleKey>>

/** 表单校验结果。 */
export interface ContactFormValidation {
  valid: boolean
  errors: ContactFormErrors
}

/** 联系人编辑器当前模式。 */
export type ContactEditorMode = 'closed' | 'create' | 'edit'

/** 联系人冲突恢复的来源：保存或删除。 */
export type ContactConflictKind = 'save' | 'delete'

/** 会重置编辑表单、需要未保存确认的待执行动作。 */
export type ContactDiscardAction =
  | { kind: 'select'; id: string }
  | { kind: 'create' }
  | { kind: 'search'; query: string; clearInput?: boolean }
  | { kind: 'close' }

/** 联系人视图状态。 */
export interface ContactsState {
  queryInput: string
  appliedQuery: string
  contacts: ContactRecord[]
  total: number
  offset: number
  limit: number
  hasMore: boolean
  loaded: boolean
  listLoading: boolean
  /** 后台刷新进行中：保留已显示的列表并允许继续搜索 / 编辑，不进入整块 Loading。 */
  listRefreshing: boolean
  loadingMore: boolean
  listError: string | null
  selectedId: string | null
  editorMode: ContactEditorMode
  editing: ContactRecord | null
  form: ContactForm
  formErrors: ContactFormErrors
  detailLoading: boolean
  saving: boolean
  deleting: boolean
  confirmDelete: boolean
  actionError: string | null
  notice: LocaleKey | null
  pendingDiscard: ContactDiscardAction | null
  conflictRefreshing: boolean
  conflictKind: ContactConflictKind | null
  conflictError: string | null
}

/** 联系人视图动作。 */
export type ContactsAction =
  | { type: 'queryInput'; value: string }
  | { type: 'search'; query: string }
  | { type: 'refresh' }
  | { type: 'backgroundRefresh' }
  | { type: 'loadMore' }
  | { type: 'listLoaded'; result: ContactListResult; append: boolean }
  | { type: 'listFailed'; message: string; append: boolean }
  | { type: 'select'; id: string }
  | { type: 'detailLoaded'; contact: ContactRecord }
  | { type: 'detailFailed'; message: string }
  | { type: 'create' }
  | { type: 'formField'; field: ContactFormField; value: string }
  | { type: 'saveStart' }
  | { type: 'saveInvalid'; errors: ContactFormErrors }
  | { type: 'saveFailed'; message: string }
  | { type: 'saveSucceeded'; contact: ContactRecord; created: boolean }
  | { type: 'deleteRequest' }
  | { type: 'deleteCancel' }
  | { type: 'deleteStart' }
  | { type: 'deleteFailed'; message: string }
  | { type: 'deleteSucceeded'; id: string }
  | { type: 'closeEditor' }
  | { type: 'dismissNotice' }
  | { type: 'discardRequest'; pending: ContactDiscardAction }
  | { type: 'discardCancel' }
  | { type: 'conflictStart'; kind: ContactConflictKind }
  | { type: 'conflictResolved'; contact: ContactRecord; kind: ContactConflictKind }
  | { type: 'conflictFailed'; message: string }
  | { type: 'reset' }

/**
 * 列表行展示名：姓名优先，其次第一个邮箱，最后退回 id。
 * @param contact - 联系人记录。
 * @returns 展示名。
 */
export function contactDisplayName(contact: ContactRecord): string {
  const name = contact.name.trim()
  if (name !== '') return name
  const email = contact.emails.find(item => item.trim() !== '')
  if (email !== undefined) return email.trim()
  return contact.id
}

/**
 * 空白联系人表单。
 * @returns 所有字段为空串的表单。
 */
export function emptyContactForm(): ContactForm {
  return {
    name: '',
    emailsText: '',
    phonesText: '',
    company: '',
    title: '',
    note: '',
    birthday: '',
  }
}

/**
 * 用已有联系人回填表单。
 * @param record - 联系人记录。
 * @returns 表单值（邮箱 / 电话按行拼接）。
 */
export function contactFormFromRecord(record: ContactRecord): ContactForm {
  return {
    name: record.name,
    emailsText: record.emails.join('\n'),
    phonesText: record.phones.join('\n'),
    company: record.company,
    title: record.title,
    note: record.note,
    birthday: record.birthday,
  }
}

/** 表单字段顺序，供脏检查与整体比较使用。 */
const CONTACT_FORM_FIELDS: readonly ContactFormField[] = [
  'name', 'emailsText', 'phonesText', 'company', 'title', 'note', 'birthday',
]

/**
 * 比较两个表单的字段值是否完全一致。
 * @param left - 表单 A。
 * @param right - 表单 B。
 * @returns 所有字段相等时为 true。
 */
export function contactFormsEqual(left: ContactForm, right: ContactForm): boolean {
  return CONTACT_FORM_FIELDS.every(field => left[field] === right[field])
}

/**
 * 当前表单相对编辑基线是否有未保存修改。
 * @param form - 当前表单。
 * @param mode - 编辑器模式。
 * @param editing - 正在编辑的记录（作为基线；新建模式以空表单为基线）。
 * @returns 有未保存修改时为 true；关闭或详情未就绪时为 false。
 */
export function isContactFormDirty(
  form: ContactForm,
  mode: ContactEditorMode,
  editing: ContactRecord | null,
): boolean {
  if (mode === 'closed') return false
  if (mode === 'create') return !contactFormsEqual(form, emptyContactForm())
  if (editing === null) return false
  return !contactFormsEqual(form, contactFormFromRecord(editing))
}

/**
 * 拆分多值文本：支持换行 / 逗号 / 分号（含全角逗号、全角分号与顿号）分隔，
 * 去空白并忽略重复值（大小写不敏感）。
 * @param text - 表单里的多行文本。
 * @returns 去重后的值列表。
 */
export function splitContactValues(text: string): string[] {
  const seen = new Set<string>()
  const values: string[] = []
  for (const part of text.split(/[\n\r,;，；、]+/)) {
    const value = part.trim()
    if (value === '') continue
    const key = value.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    values.push(value)
  }
  return values
}

/**
 * 校验联系人表单。
 * @param form - 当前表单。
 * @returns 校验结果与字段错误词条键。
 */
export function validateContactForm(form: ContactForm): ContactFormValidation {
  const errors: ContactFormErrors = {}
  const name = form.name.trim()
  if (name === '') errors.name = 'contacts.error.nameRequired'
  else if (name.length > MAX_CONTACT_NAME_LENGTH) errors.name = 'contacts.error.nameTooLong'

  if (form.company.trim().length > MAX_CONTACT_COMPANY_LENGTH) {
    errors.company = 'contacts.error.companyTooLong'
  }
  if (form.title.trim().length > MAX_CONTACT_TITLE_LENGTH) {
    errors.title = 'contacts.error.titleTooLong'
  }
  if (form.birthday.trim().length > MAX_CONTACT_BIRTHDAY_LENGTH) {
    errors.birthday = 'contacts.error.birthdayTooLong'
  }
  if (form.note.trim().length > MAX_CONTACT_NOTE_LENGTH) {
    errors.note = 'contacts.error.noteTooLong'
  }

  const emails = splitContactValues(form.emailsText)
  if (emails.length > MAX_CONTACT_EMAILS) {
    errors.emailsText = 'contacts.error.emailsTooMany'
  } else if (emails.some(email => email.length > MAX_CONTACT_EMAIL_LENGTH)) {
    errors.emailsText = 'contacts.error.emailTooLong'
  } else if (emails.some(email => !isEmailAddress(email))) {
    errors.emailsText = 'contacts.error.emailInvalid'
  }

  const phones = splitContactValues(form.phonesText)
  if (phones.length > MAX_CONTACT_PHONES) {
    errors.phonesText = 'contacts.error.phonesTooMany'
  } else if (phones.some(phone => phone.length > MAX_CONTACT_PHONE_LENGTH)) {
    errors.phonesText = 'contacts.error.phoneTooLong'
  }
  return { valid: Object.keys(errors).length === 0, errors }
}

/**
 * 把表单转成新建联系人的请求体；名 / 姓不在表单中，新建联系人时留空（不传该字段）。
 * @param form - 已通过校验的表单。
 * @returns ContactInput。
 */
export function contactInputFromForm(form: ContactForm): ContactInput {
  return {
    name: form.name.trim(),
    emails: splitContactValues(form.emailsText),
    phones: splitContactValues(form.phonesText),
    company: form.company.trim(),
    title: form.title.trim(),
    note: form.note.trim(),
    birthday: form.birthday.trim(),
  }
}

/**
 * 把表单转成更新联系人的请求体（带原记录 id、etag，以及原记录带有的 firstName / lastName）。
 * 详情表单不再编辑名 / 姓，原记录的值原样透传，避免保存时清空或丢失已有数据。
 * @param form - 当前表单。
 * @param record - 正在编辑的记录（提供 id、etag，以及可选的 firstName / lastName）。
 * @returns ContactUpdateInput。
 */
export function contactUpdateInputFromForm(
  form: ContactForm,
  record: Pick<ContactRecord, 'id' | 'etag'> & Partial<Pick<ContactRecord, 'firstName' | 'lastName'>>,
): ContactUpdateInput {
  const input: ContactUpdateInput = {
    id: record.id,
    emails: splitContactValues(form.emailsText),
    phones: splitContactValues(form.phonesText),
    company: form.company.trim(),
    title: form.title.trim(),
    note: form.note.trim(),
    birthday: form.birthday.trim(),
  }
  // 详情表单不再展示名 / 姓：原记录带这两个字段时原样透传，避免保存时把已有数据清空或丢失。
  // 更新入参是部分更新，记录未提供这些字段时省略（宿主保持原值）。
  if (record.firstName !== undefined) input.firstName = record.firstName
  if (record.lastName !== undefined) input.lastName = record.lastName
  const name = form.name.trim()
  if (name !== '') input.name = name
  if (record.etag !== '') input.etag = record.etag
  return input
}

/**
 * 构造删除请求体；记录带 etag 时一并提交作乐观并发校验。
 * @param record - 要删除的记录。
 * @returns ContactDeleteInput。
 */
export function contactDeleteInputFromRecord(record: Pick<ContactRecord, 'id' | 'etag'>): ContactDeleteInput {
  return record.etag === '' ? { id: record.id } : { id: record.id, etag: record.etag }
}

/**
 * 构造联系人列表查询参数（搜索词去空白，空串时省略）。
 * @param query - 搜索词。
 * @param offset - 起始偏移。
 * @returns 列表查询参数。
 */
export function contactListQuery(query: string, offset: number): ContactListQuery {
  const trimmed = query.trim()
  const result: ContactListQuery = { limit: CONTACT_PAGE_LIMIT, offset }
  if (trimmed !== '') result.query = trimmed
  return result
}

/**
 * 合并两页联系人：按 id 去重，已有 id 用新记录覆盖，新 id 追加在后。
 * @param existing - 已加载的联系人。
 * @param incoming - 新一页联系人。
 * @returns 合并后的新数组。
 */
export function mergeContacts(
  existing: readonly ContactRecord[],
  incoming: readonly ContactRecord[],
): ContactRecord[] {
  const merged = [...existing]
  const positions = new Map<string, number>()
  for (let index = 0; index < merged.length; index += 1) positions.set(merged[index].id, index)
  for (const contact of incoming) {
    const position = positions.get(contact.id)
    if (position === undefined) {
      positions.set(contact.id, merged.length)
      merged.push(contact)
    } else {
      merged[position] = contact
    }
  }
  return merged
}

/**
 * 初始联系人视图状态。
 * @returns 空列表、关闭编辑器、未加载。
 */
export function initialContactsState(): ContactsState {
  return {
    queryInput: '',
    appliedQuery: '',
    contacts: [],
    total: 0,
    offset: 0,
    limit: CONTACT_PAGE_LIMIT,
    hasMore: false,
    loaded: false,
    listLoading: false,
    listRefreshing: false,
    loadingMore: false,
    listError: null,
    selectedId: null,
    editorMode: 'closed',
    editing: null,
    form: emptyContactForm(),
    formErrors: {},
    detailLoading: false,
    saving: false,
    deleting: false,
    confirmDelete: false,
    actionError: null,
    notice: null,
    pendingDiscard: null,
    conflictRefreshing: false,
    conflictKind: null,
    conflictError: null,
  }
}

/** 清空当前选中与编辑器状态。 */
function clearedSelection(): Pick<
  ContactsState,
  | 'selectedId'
  | 'editorMode'
  | 'editing'
  | 'form'
  | 'formErrors'
  | 'detailLoading'
  | 'saving'
  | 'deleting'
  | 'confirmDelete'
  | 'actionError'
  | 'pendingDiscard'
  | 'conflictRefreshing'
  | 'conflictKind'
  | 'conflictError'
> {
  return {
    selectedId: null,
    editorMode: 'closed',
    editing: null,
    form: emptyContactForm(),
    formErrors: {},
    detailLoading: false,
    saving: false,
    deleting: false,
    confirmDelete: false,
    actionError: null,
    pendingDiscard: null,
    conflictRefreshing: false,
    conflictKind: null,
    conflictError: null,
  }
}

/**
 * 联系人视图状态机。
 * @param state - 当前状态。
 * @param action - 动作。
 * @returns 新状态（不修改入参）。
 */
export function contactsReducer(state: ContactsState, action: ContactsAction): ContactsState {
  switch (action.type) {
    case 'queryInput':
      return { ...state, queryInput: action.value }

    case 'search': {
      if (state.saving || state.deleting || state.conflictRefreshing || state.pendingDiscard !== null) return state
      const query = action.query.trim()
      return {
        ...state,
        appliedQuery: query,
        contacts: [],
        total: 0,
        offset: 0,
        hasMore: false,
        loaded: true,
        listLoading: true,
        listRefreshing: false,
        loadingMore: false,
        listError: null,
        ...clearedSelection(),
        notice: null,
      }
    }

    case 'refresh':
      return { ...state, listLoading: true, listRefreshing: false, loadingMore: false, listError: null }

    // 后台刷新：已有缓存列表在屏时不清空列表、不锁搜索 / 编辑，只挂轻量刷新标记。
    case 'backgroundRefresh':
      return { ...state, listRefreshing: true, listError: null }

    case 'loadMore':
      if (!state.hasMore || state.listLoading || state.listRefreshing || state.loadingMore
        || state.saving || state.deleting) return state
      return { ...state, loadingMore: true, listError: null }

    case 'listLoaded': {
      const contacts = action.append
        ? mergeContacts(state.contacts, action.result.contacts)
        : action.result.contacts
      return {
        ...state,
        contacts,
        total: action.result.total,
        offset: action.result.offset + action.result.contacts.length,
        limit: action.result.limit,
        hasMore: action.result.hasMore,
        loaded: true,
        listLoading: false,
        listRefreshing: false,
        loadingMore: false,
        listError: null,
      }
    }

    case 'listFailed':
      return {
        ...state,
        loaded: true,
        listLoading: false,
        listRefreshing: false,
        loadingMore: false,
        listError: action.message,
      }

    case 'select':
      if (state.saving || state.deleting || state.conflictRefreshing || state.pendingDiscard !== null) return state
      return {
        ...state,
        selectedId: action.id,
        editorMode: 'edit',
        editing: null,
        form: emptyContactForm(),
        formErrors: {},
        detailLoading: true,
        saving: false,
        deleting: false,
        confirmDelete: false,
        actionError: null,
        notice: null,
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictKind: null,
        conflictError: null,
      }

    case 'detailLoaded':
      if (state.editorMode !== 'edit' || state.selectedId !== action.contact.id) return state
      return {
        ...state,
        selectedId: action.contact.id,
        editorMode: 'edit',
        editing: action.contact,
        form: contactFormFromRecord(action.contact),
        formErrors: {},
        detailLoading: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        actionError: null,
        notice: null,
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictKind: null,
        conflictError: null,
      }

    case 'detailFailed':
      return { ...state, detailLoading: false, pendingDiscard: null, actionError: action.message }

    case 'create':
      if (state.saving || state.deleting || state.conflictRefreshing || state.pendingDiscard !== null) return state
      return {
        ...state,
        selectedId: null,
        editorMode: 'create',
        editing: null,
        form: emptyContactForm(),
        formErrors: {},
        detailLoading: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        actionError: null,
        notice: null,
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictKind: null,
        conflictError: null,
      }

    case 'formField': {
      if (state.saving || state.deleting || state.conflictRefreshing) return state
      const formErrors = { ...state.formErrors }
      delete formErrors[action.field]
      return {
        ...state,
        form: { ...state.form, [action.field]: action.value },
        formErrors,
        actionError: null,
        notice: null,
      }
    }

    case 'saveStart':
      if (state.saving || state.deleting || state.conflictRefreshing || state.pendingDiscard !== null
        || state.editorMode === 'closed') return state
      return {
        ...state,
        saving: true,
        formErrors: {},
        actionError: null,
        notice: null,
        confirmDelete: false,
        conflictKind: null,
        conflictError: null,
      }

    case 'saveInvalid':
      return { ...state, formErrors: action.errors, actionError: null, notice: null }

    case 'saveFailed':
      return { ...state, saving: false, actionError: action.message }

    case 'saveSucceeded': {
      const exists = state.contacts.some(contact => contact.id === action.contact.id)
      const contacts = exists
        ? state.contacts.map(contact => contact.id === action.contact.id ? action.contact : contact)
        : state.contacts
      return {
        ...state,
        contacts,
        saving: false,
        detailLoading: false,
        deleting: false,
        confirmDelete: false,
        selectedId: action.contact.id,
        editorMode: 'edit',
        editing: action.contact,
        form: contactFormFromRecord(action.contact),
        formErrors: {},
        actionError: null,
        notice: action.created ? 'contacts.notice.created' : 'contacts.notice.saved',
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictKind: null,
        conflictError: null,
      }
    }

    case 'deleteRequest':
      if (state.editorMode !== 'edit' || state.editing === null || state.saving || state.deleting
        || state.conflictRefreshing || state.conflictError !== null || state.pendingDiscard !== null) return state
      return { ...state, confirmDelete: true, actionError: null }

    case 'deleteCancel':
      if (state.deleting || state.conflictRefreshing) return state
      return { ...state, confirmDelete: false }

    case 'deleteStart':
      if (state.editing === null || !state.confirmDelete || state.deleting || state.saving
        || state.conflictRefreshing || state.conflictError !== null || state.pendingDiscard !== null) return state
      return {
        ...state,
        deleting: true,
        actionError: null,
        notice: null,
        conflictKind: null,
        conflictError: null,
      }

    case 'deleteFailed':
      return { ...state, deleting: false, actionError: action.message }

    case 'deleteSucceeded':
      return {
        ...state,
        contacts: state.contacts.filter(contact => contact.id !== action.id),
        total: Math.max(0, state.total - 1),
        ...clearedSelection(),
        notice: 'contacts.notice.deleted',
      }

    case 'closeEditor':
      if (state.saving || state.deleting || state.conflictRefreshing || state.pendingDiscard !== null) return state
      return { ...state, ...clearedSelection(), notice: null }

    case 'dismissNotice':
      return { ...state, notice: null }

    case 'discardRequest':
      if (state.editorMode === 'closed' || state.saving || state.deleting || state.conflictRefreshing) return state
      return { ...state, pendingDiscard: action.pending, confirmDelete: false, actionError: null, notice: null }

    case 'discardCancel':
      return { ...state, pendingDiscard: null }

    case 'conflictStart':
      if (state.editorMode !== 'edit' || state.editing === null) return state
      return {
        ...state,
        saving: false,
        deleting: false,
        confirmDelete: false,
        pendingDiscard: null,
        detailLoading: false,
        conflictRefreshing: true,
        conflictKind: action.kind,
        conflictError: null,
        actionError: null,
        notice: null,
      }

    case 'conflictResolved': {
      if (state.editorMode !== 'edit' || state.selectedId !== action.contact.id) return state
      const exists = state.contacts.some(contact => contact.id === action.contact.id)
      const contacts = exists
        ? state.contacts.map(contact => contact.id === action.contact.id ? action.contact : contact)
        : state.contacts
      return {
        ...state,
        contacts,
        selectedId: action.contact.id,
        editorMode: 'edit',
        editing: action.contact,
        // 保留本地表单内容（不被服务端最新版本静默覆盖），只更新编辑基线与 etag。
        form: state.form,
        formErrors: {},
        detailLoading: false,
        saving: false,
        deleting: false,
        confirmDelete: false,
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictKind: null,
        conflictError: null,
        actionError: null,
        notice: action.kind === 'delete'
          ? 'contacts.notice.deleteConflictRefreshed'
          : 'contacts.notice.conflictRefreshed',
      }
    }

    case 'conflictFailed':
      return {
        ...state,
        saving: false,
        deleting: false,
        pendingDiscard: null,
        conflictRefreshing: false,
        conflictError: action.message,
        actionError: null,
        notice: null,
      }

    case 'reset':
      return initialContactsState()
  }
}
