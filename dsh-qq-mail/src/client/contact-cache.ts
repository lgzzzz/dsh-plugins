/**
 * 通讯录的会话级内存缓存。
 *
 * 通讯录视图离开邮箱主面板后会卸载，重新进入时先同步还原上次已加载的联系人列表 /
 * 查询条件 / 已加载的选中联系人详情，再在后台刷新最新数据。缓存只存在于当前页面内存中，
 * 按邮箱账户地址隔离，不写入任何持久化存储（刷新页面即失效），避免联系人数据落盘。
 *
 * 缓存只保存可展示的数据与基线记录，不保存未保存的表单编辑、删除确认、冲突 / 错误提示
 * 或加载中的瞬时状态；还原后表单内容由已加载的联系人记录重新生成。
 */

import type { ContactRecord } from '../protocol.ts'
import {
  contactFormFromRecord,
  emptyContactForm,
  initialContactsState,
} from './contacts.ts'
import type { ContactsState } from './contacts.ts'

/** 重新进入通讯录时可同步还原的界面快照。 */
export interface ContactsCacheSnapshot {
  /** 已加载的联系人列表（当前查询下已加载的分页范围）。 */
  contacts: ContactRecord[]
  /** 当前查询过滤后的总数。 */
  total: number
  /** 已加载列表末尾的偏移。 */
  offset: number
  /** 最近一次列表结果的分页大小。 */
  limit: number
  /** 是否还有下一页。 */
  hasMore: boolean
  /** 是否曾经成功加载过列表。 */
  loaded: boolean
  /** 搜索输入框里的文本（可能尚未提交）。 */
  queryInput: string
  /** 当前列表已应用的查询词。 */
  appliedQuery: string
  /** 已加载详情的联系人 id；没有可还原的详情时为 null。 */
  selectedId: string | null
  /** 已加载的选中联系人详情（作为编辑基线）；未加载详情时为 null。 */
  detail: ContactRecord | null
}

/** 按归一化邮箱地址索引的会话缓存。 */
const snapshots = new Map<string, ContactsCacheSnapshot>()

/**
 * 归一化缓存键：邮箱地址去首尾空白并转小写。
 * @param address - 邮箱地址。
 * @returns 缓存键。
 */
export function contactsCacheKey(address: string): string {
  return address.trim().toLowerCase()
}

/** 深拷贝联系人记录，避免缓存与界面状态共享可变数组或对象。 */
function copyContact(contact: ContactRecord): ContactRecord {
  return { ...contact, emails: [...contact.emails], phones: [...contact.phones] }
}

/** 拷贝整份快照，读写两侧都与缓存内部存储隔离。 */
function copySnapshot(snapshot: ContactsCacheSnapshot): ContactsCacheSnapshot {
  return {
    ...snapshot,
    contacts: snapshot.contacts.map(copyContact),
    detail: snapshot.detail === null ? null : copyContact(snapshot.detail),
  }
}

/**
 * 保存（覆盖）某个邮箱账户的通讯录快照。未加载过的快照不写入，并清掉该地址的旧缓存。
 * @param address - 邮箱账户地址；空地址忽略。
 * @param snapshot - 当前界面快照；快照对象视为只读，缓存内部另存拷贝。
 */
export function saveContactsCache(address: string, snapshot: ContactsCacheSnapshot): void {
  const key = contactsCacheKey(address)
  if (key === '') return
  if (!snapshot.loaded) {
    snapshots.delete(key)
    return
  }
  snapshots.set(key, copySnapshot(snapshot))
}

/**
 * 读取指定邮箱账户的通讯录快照。
 * @param address - 邮箱账户地址。
 * @returns 该账户的快照拷贝；没有缓存时为 null。
 */
export function readContactsCache(address: string): ContactsCacheSnapshot | null {
  const snapshot = snapshots.get(contactsCacheKey(address))
  return snapshot === undefined ? null : copySnapshot(snapshot)
}

/**
 * 清除通讯录缓存；省略地址时清空全部账户（账户切换 / 清除 / 重置时使用）。
 * @param address - 只清除这个邮箱地址；省略则清空全部。
 */
export function clearContactsCache(address?: string): void {
  if (address === undefined) {
    snapshots.clear()
    return
  }
  snapshots.delete(contactsCacheKey(address))
}

/**
 * 从通讯录视图状态提取可缓存的快照。
 *
 * 只保留列表与查询状态，以及“已加载完成的选中联系人详情”（即编辑基线记录）；
 * 未保存的表单编辑、删除确认、未保存放弃确认、冲突 / 错误提示与加载中标记都不进入快照。
 * 选中联系人详情尚未加载完成时不还原选中状态，避免重新进入后停在半加载的编辑器。
 * @param state - 当前通讯录视图状态。
 * @returns 界面快照。
 */
export function contactsCacheSnapshotFromState(state: ContactsState): ContactsCacheSnapshot {
  const detail = state.editorMode === 'edit'
    && state.selectedId !== null
    && state.editing !== null
    && state.editing.id === state.selectedId
    ? state.editing
    : null
  return {
    contacts: state.contacts,
    total: state.total,
    offset: state.offset,
    limit: state.limit,
    hasMore: state.hasMore,
    loaded: state.loaded,
    queryInput: state.queryInput,
    appliedQuery: state.appliedQuery,
    selectedId: detail === null ? null : detail.id,
    detail,
  }
}

/**
 * 用缓存快照还原通讯录视图的初始状态。
 *
 * 还原列表、分页、搜索词与已加载的选中联系人详情（表单由详情记录重新生成，不恢复未保存修改）；
 * 其余瞬时状态（加载中、错误、删除确认、放弃确认、冲突恢复等）一律回到初始值。
 * 没有缓存或快照未加载过时返回空初始状态，保持首次进入的整块 Loading 行为。
 * @param snapshot - 缓存快照；没有缓存时为 null。
 * @returns 可用于 useReducer 初始化的视图状态。
 */
export function contactsStateFromCache(snapshot: ContactsCacheSnapshot | null): ContactsState {
  const base = initialContactsState()
  if (snapshot === null || !snapshot.loaded) return base
  const detail = snapshot.detail !== null && snapshot.selectedId === snapshot.detail.id
    ? snapshot.detail
    : null
  return {
    ...base,
    queryInput: snapshot.queryInput,
    appliedQuery: snapshot.appliedQuery,
    contacts: snapshot.contacts,
    total: snapshot.total,
    offset: snapshot.offset,
    limit: snapshot.limit > 0 ? snapshot.limit : base.limit,
    hasMore: snapshot.hasMore,
    loaded: true,
    selectedId: detail === null ? null : detail.id,
    editorMode: detail === null ? 'closed' : 'edit',
    editing: detail,
    form: detail === null ? emptyContactForm() : contactFormFromRecord(detail),
  }
}
