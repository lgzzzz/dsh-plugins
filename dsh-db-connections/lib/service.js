/**
 * 连接配置的业务层：工具（lib/tools.js）与 Web 路由（lib/http.js）共用这**同一个** service 实例。
 *
 * 约定：
 *   - 所有方法都返回 `{ ok:true, … }` 或 `{ ok:false, error:{ code, message, field? } }`，
 *     不把异常抛给调用方。内部校验抛的 {@link ConnectionError} 在这里统一收口成失败信封。
 *   - 业务操作全部走 store 的串行写队列；返回给外部的只有 {@link toView} 的脱敏视图，
 *     密码永不出现，URL 的 userinfo 已替换成 `***:***`。
 *   - 这里不连接任何数据库、不测试连通性、不执行命令；只读写本机 JSON 配置。
 */

import {
  ConnectionError,
  assertNameAvailable,
  createConnectionId,
  isPlainObject,
  mergePatch,
  nameKey,
  normalizeComplete,
  normalizeCreateInput,
  normalizePatchInput,
  toView,
  uniqueCopyName,
} from './model.js'
import { MAX_CONNECTIONS } from './store.js'
import { CONNECTION_TYPES, findConnectionType, typeInfo } from './types.js'

/** IO 失败时给用户看的通用消息：不暴露本机路径。 */
const IO_ERROR_MESSAGE = '读写连接配置失败，请检查本机磁盘状态后重试'

/**
 * 把内部异常转成失败信封：业务错误保留 code/field，其余一律 IO_ERROR。
 * @param {unknown} error 内部异常。
 * @returns {{ok: false, error: {code: string, message: string, field?: string}}} 失败信封。
 */
function failureOf(error) {
  if (error instanceof ConnectionError) {
    return {
      ok: false,
      error: {
        code: error.code,
        message: error.message,
        ...(error.field === undefined ? {} : { field: error.field }),
      },
    }
  }
  return { ok: false, error: { code: 'IO_ERROR', message: IO_ERROR_MESSAGE } }
}

/**
 * 规范化并校验连接 id。
 * @param {unknown} id 调用方传入的 id。
 * @returns {string} 可用的 id。
 */
function requireConnectionId(id) {
  if (typeof id !== 'string' || id.trim() === '') {
    throw new ConnectionError('INVALID_INPUT', '缺少连接 id', 'id')
  }
  return id.trim()
}

/**
 * 按 id 取记录；找不到抛 NOT_FOUND。
 * @param {Array<Record<string, unknown>>} connections 记录列表。
 * @param {string} id 连接 id。
 * @returns {Record<string, unknown>} 记录。
 */
function findOrThrow(connections, id) {
  const record = connections.find(entry => isPlainObject(entry) && entry.id === id)
  if (record === undefined) {
    throw new ConnectionError('NOT_FOUND', `找不到 id 为「${id}」的连接配置`, 'id')
  }
  return record
}

/**
 * 按 updatedAt 倒序（ISO 字符串可直接比较），同刻按名称稳定排序。
 * @param {Array<Record<string, unknown>>} connections 记录列表。
 * @returns {Array<Record<string, unknown>>} 新数组。
 */
function sortByUpdated(connections) {
  return [...connections].sort((left, right) => {
    const leftTime = typeof left.updatedAt === 'string' ? left.updatedAt : ''
    const rightTime = typeof right.updatedAt === 'string' ? right.updatedAt : ''
    if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1
    return String(left.name ?? '').localeCompare(String(right.name ?? ''))
  })
}

/**
 * query 模糊匹配 name / host / database / notes，大小写不敏感。
 * @param {Record<string, unknown>} entry 记录。
 * @param {string} query 已小写化的查询串。
 * @returns {boolean} 是否命中。
 */
function matchesQuery(entry, query) {
  if (query === '') return true
  return ['name', 'host', 'database', 'notes']
    .map(key => (typeof entry[key] === 'string' ? entry[key].toLowerCase() : ''))
    .some(text => text.includes(query))
}

/**
 * 把规范化字段组装成存储形态的记录。
 * @param {ReturnType<typeof normalizeComplete>} input 规范化字段。
 * @param {string} id 连接 id。
 * @param {string} createdAt 创建时间。
 * @param {string} updatedAt 更新时间。
 * @returns {Record<string, unknown>} 存储形态记录。
 */
function buildStoredRecord(input, id, createdAt, updatedAt) {
  return {
    id,
    name: input.name,
    type: input.type,
    ...(input.host === undefined ? {} : { host: input.host }),
    port: input.port,
    ...(input.username === undefined ? {} : { username: input.username }),
    ...(input.password === undefined ? {} : { password: input.password }),
    ...(input.database === undefined ? {} : { database: input.database }),
    sslMode: input.sslMode,
    ...(input.url === undefined ? {} : { url: input.url }),
    ...(input.notes === undefined ? {} : { notes: input.notes }),
    readOnly: input.readOnly,
    createdAt,
    updatedAt,
  }
}

/**
 * 创建连接配置业务对象。
 * @param {object} options 选项。
 * @param {ReturnType<import('./store.js').createConnectionStore>} options.store 已 `await load()` 的 store。
 * @param {() => Date} [options.now] 时钟（测试用）。
 * @returns {object} service：types / list / get / create / update / duplicate / remove / stateView。
 */
export function createService({ store, now = () => new Date() } = {}) {
  if (store === undefined || store === null || typeof store.update !== 'function') {
    throw new TypeError('createService 需要已加载的 store')
  }
  const timestamp = () => now().toISOString()

  return {
    /**
     * 类型目录（可选的模糊过滤只作用于 key / 显示名）。
     * @param {{query?: string}} [input] 过滤条件。
     * @returns {Promise<{ok: true, count: number, types: Array<{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: string[]}>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async types(input = {}) {
      try {
        const options = isPlainObject(input) ? input : {}
        if (options.query !== undefined && options.query !== null && typeof options.query !== 'string') {
          throw new ConnectionError('INVALID_INPUT', 'query 必须是字符串', 'query')
        }
        const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
        const types = CONNECTION_TYPES
          .filter(entry => query === '' || entry.key.includes(query) || entry.label.toLowerCase().includes(query))
          .map(typeInfo)
        return { ok: true, count: types.length, types }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 列出连接（脱敏视图），按 updatedAt 倒序。
     * @param {{query?: string, type?: string}} [input] 过滤条件。
     * @returns {Promise<{ok: true, total: number, connections: Array<Record<string, unknown>>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async list(input = {}) {
      try {
        const options = isPlainObject(input) ? input : {}
        if (options.query !== undefined && options.query !== null && typeof options.query !== 'string') {
          throw new ConnectionError('INVALID_INPUT', 'query 必须是字符串', 'query')
        }
        if (options.type !== undefined && options.type !== null && options.type !== '') {
          if (typeof options.type !== 'string') {
            throw new ConnectionError('INVALID_INPUT', 'type 必须是字符串', 'type')
          }
          if (findConnectionType(options.type.trim()) === undefined) {
            throw new ConnectionError('UNKNOWN_TYPE', '不支持的连接类型；只支持 mysql / redis / mongodb', 'type')
          }
        }
        const type = typeof options.type === 'string' ? options.type.trim() : ''
        const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''
        const connections = sortByUpdated(store.snapshot().connections)
          .filter(entry => (type === '' || entry.type === type) && matchesQuery(entry, query))
          .map(toView)
        return { ok: true, total: connections.length, connections }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 取单条连接（脱敏视图）。
     * @param {unknown} id 连接 id。
     * @returns {Promise<{ok: true, connection: Record<string, unknown>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async get(id) {
      try {
        const record = findOrThrow(store.snapshot().connections, requireConnectionId(id))
        return { ok: true, connection: toView(record) }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 新建连接配置。密码只写入，返回视图永远不含它。
     * @param {unknown} profile 连接字段。
     * @returns {Promise<{ok: true, connection: Record<string, unknown>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async create(profile) {
      try {
        const input = normalizeCreateInput(profile)
        const createdAt = timestamp()
        let record
        const state = await store.update(current => {
          assertNameAvailable(current.connections, input.name)
          if (current.connections.length >= MAX_CONNECTIONS) {
            throw new ConnectionError('LIMIT_REACHED', `最多保存 ${MAX_CONNECTIONS} 个连接配置`, undefined)
          }
          record = buildStoredRecord(input, createConnectionId(current.connections), createdAt, createdAt)
          return { ...current, connections: [...current.connections, record] }
        })
        const created = state.connections.find(entry => entry.id === record.id)
        return { ok: true, connection: toView(created ?? record) }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 修改连接配置：省略的字段不改；`password: ""` 表示清除密码。
     * @param {unknown} id 连接 id。
     * @param {unknown} patch 增量字段。
     * @returns {Promise<{ok: true, connection: Record<string, unknown>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async update(id, patch) {
      try {
        const connectionId = requireConnectionId(id)
        const existing = findOrThrow(store.snapshot().connections, connectionId)
        const normalizedPatch = normalizePatchInput(patch ?? {})
        const candidate = normalizeComplete(mergePatch(existing, normalizedPatch))
        const updatedAt = timestamp()
        const state = await store.update(current => {
          const target = findOrThrow(current.connections, connectionId)
          assertNameAvailable(current.connections, candidate.name, connectionId)
          const nextRecord = buildStoredRecord(
            candidate,
            connectionId,
            typeof target.createdAt === 'string' ? target.createdAt : updatedAt,
            updatedAt,
          )
          return {
            ...current,
            connections: current.connections.map(entry => (entry.id === connectionId ? nextRecord : entry)),
          }
        })
        const updated = state.connections.find(entry => entry.id === connectionId)
        return { ok: true, connection: toView(updated ?? buildStoredRecord(candidate, connectionId, existing.createdAt, updatedAt)) }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 复制连接（含密码）：默认名称 `${name} 副本`，重名自动追加 ` 2` / ` 3` …
     * @param {unknown} id 源连接 id。
     * @param {unknown} [newName] 期望的新名称；省略用默认名。
     * @returns {Promise<{ok: true, connection: Record<string, unknown>} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async duplicate(id, newName) {
      try {
        const sourceId = requireConnectionId(id)
        const source = findOrThrow(store.snapshot().connections, sourceId)
        let requested
        if (newName === undefined || newName === null) {
          requested = `${source.name} 副本`
        } else if (typeof newName !== 'string') {
          throw new ConnectionError('INVALID_INPUT', 'newName 必须是字符串', 'newName')
        } else {
          requested = newName.trim() === '' ? `${source.name} 副本` : newName
        }
        const createdAt = timestamp()
        let record
        const state = await store.update(current => {
          const target = findOrThrow(current.connections, sourceId)
          if (current.connections.length >= MAX_CONNECTIONS) {
            throw new ConnectionError('LIMIT_REACHED', `最多保存 ${MAX_CONNECTIONS} 个连接配置`, undefined)
          }
          const copy = normalizeComplete(target)
          const name = uniqueCopyName(requested, current.connections)
          record = buildStoredRecord(
            { ...copy, name },
            createConnectionId(current.connections),
            createdAt,
            createdAt,
          )
          return { ...current, connections: [...current.connections, record] }
        })
        const created = state.connections.find(entry => entry.id === record.id)
        return { ok: true, connection: toView(created ?? record) }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * 删除连接：confirmName 必须与当前 name 完全一致。
     * @param {unknown} id 连接 id。
     * @param {unknown} confirmName 用户输入的确认名。
     * @returns {Promise<{ok: true, deleted: {id: string, name: string}} | {ok: false, error: {code: string, message: string, field?: string}}>} 结果。
     */
    async remove(id, confirmName) {
      try {
        const connectionId = requireConnectionId(id)
        const existing = findOrThrow(store.snapshot().connections, connectionId)
        if (typeof confirmName !== 'string' || confirmName !== existing.name) {
          throw new ConnectionError('CONFIRM_MISMATCH', '确认名必须与当前连接名完全一致', 'confirmName')
        }
        await store.update(current => {
          const target = findOrThrow(current.connections, connectionId)
          if (typeof confirmName !== 'string' || confirmName !== target.name) {
            throw new ConnectionError('CONFIRM_MISMATCH', '确认名必须与当前连接名完全一致', 'confirmName')
          }
          return { ...current, connections: current.connections.filter(entry => entry.id !== connectionId) }
        })
        return { ok: true, deleted: { id: connectionId, name: existing.name } }
      } catch (error) {
        return failureOf(error)
      }
    },

    /**
     * Web UI 用的整页状态：脱敏列表 + 类型目录 + 计数。同步、无 IO。
     * @returns {{ok: true, connections: Array<Record<string, unknown>>, types: Array<Record<string, unknown>>, stats: {count: number}}} 状态。
     */
    stateView() {
      const connections = sortByUpdated(store.snapshot().connections).map(toView)
      return {
        ok: true,
        connections,
        types: CONNECTION_TYPES.map(typeInfo),
        stats: { count: connections.length },
      }
    },
  }
}
