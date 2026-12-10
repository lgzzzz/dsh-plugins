/**
 * 连接类型目录（纯数据）：本插件只支持 MySQL / Redis / MongoDB 三种。
 *
 * 先收窄范围是刻意的：三种类型的默认端口与 URL scheme 都是固定事实，字段集也只有
 * host / port / username / password / database / sslMode / url / notes / readOnly。
 * 没有 SSH、证书路径、驱动选择、分组、标签、颜色等字段。
 */

/** 三种连接类型的固定顺序与元数据。 */
export const CONNECTION_TYPES = Object.freeze([
  Object.freeze({
    key: 'mysql',
    label: 'MySQL',
    group: 'relational',
    mode: 'network',
    defaultPort: 3306,
    urlSchemes: Object.freeze(['mysql://']),
  }),
  Object.freeze({
    key: 'redis',
    label: 'Redis',
    group: 'key-value',
    mode: 'network',
    defaultPort: 6379,
    urlSchemes: Object.freeze(['redis://', 'rediss://']),
  }),
  Object.freeze({
    key: 'mongodb',
    label: 'MongoDB',
    group: 'document',
    mode: 'network',
    defaultPort: 27017,
    urlSchemes: Object.freeze(['mongodb://', 'mongodb+srv://']),
  }),
])

/** 类型键列表，供 JSON Schema 的 enum 使用。 */
export const CONNECTION_TYPE_KEYS = Object.freeze(CONNECTION_TYPES.map(entry => entry.key))

/** 允许的 sslMode（只记录偏好，不实施 TLS 校验）。 */
export const SSL_MODES = Object.freeze(['disable', 'prefer', 'require', 'verify-full'])

/** sslMode 的默认值。 */
export const DEFAULT_SSL_MODE = 'prefer'

/** key → 类型目录项。 */
const TYPES_BY_KEY = new Map(CONNECTION_TYPES.map(entry => [entry.key, entry]))

/**
 * 按 key 查类型目录项。
 * @param {unknown} key 类型键。
 * @returns {{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: readonly string[]} | undefined} 类型目录项；不认识的 key 返回 undefined。
 */
export function findConnectionType(key) {
  return typeof key === 'string' ? TYPES_BY_KEY.get(key) : undefined
}

/**
 * 对外类型信息（字段固定为 key/label/group/mode/defaultPort/urlSchemes）。
 * 每次返回新对象与新数组，调用方改动不会污染目录。
 * @param {{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: readonly string[]}} entry 类型目录项。
 * @returns {{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: string[]}} 类型信息。
 */
export function typeInfo(entry) {
  return {
    key: entry.key,
    label: entry.label,
    group: entry.group,
    mode: entry.mode,
    defaultPort: entry.defaultPort,
    urlSchemes: [...entry.urlSchemes],
  }
}

/**
 * 全部类型信息（新数组）。
 * @returns {Array<{key: string, label: string, group: string, mode: string, defaultPort: number, urlSchemes: string[]}>} 类型列表。
 */
export function connectionTypeInfos() {
  return CONNECTION_TYPES.map(typeInfo)
}

/**
 * 某类型的显示名；未知类型回退为 key 本身。
 * @param {unknown} key 类型键。
 * @returns {string} 显示名。
 */
export function typeLabel(key) {
  return findConnectionType(key)?.label ?? (typeof key === 'string' ? key : '')
}
