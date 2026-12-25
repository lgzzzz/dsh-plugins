/**
 * 连接类型目录（纯数据）：MySQL / PostgreSQL / SQLite / MongoDB / Redis。
 *
 * 每种类型声明适用字段与能力，HTTP `/state`、`db_connection_types` 与浏览器半部
 * 都从这里取，避免前端重复一份类型知识。
 */

import type {
  ConnectionKind,
  ConnectionMode,
  DatabaseKind,
  DbType,
  TypeCapabilities,
  TypeFields,
  TypeInfo,
} from '../protocol.ts'

/** 目录项：类型信息 + 可选的展示备注。 */
export interface TypeDefinition extends TypeInfo {
  /** 表单里的数据库字段说明词条键。 */
  databaseKind: DatabaseKind
}

/** 网络类型通用的字段集。 */
const NETWORK_FIELDS: TypeFields = Object.freeze({
  host: true,
  port: true,
  username: true,
  password: true,
  database: true,
  schema: false,
  ssl: true,
  url: true,
})

/** SQL 类型通用的能力集（schema 单独覆盖：只有 PostgreSQL 有独立的 schema 层级）。 */
const SQL_CAPABILITIES: TypeCapabilities = Object.freeze({
  sql: true,
  schema: false,
  rows: true,
  writes: true,
  script: true,
  import: true,
  mongo: false,
  keyspace: false,
  command: false,
})

/** 五种连接类型的固定顺序与元数据。 */
export const CONNECTION_TYPES: readonly TypeDefinition[] = Object.freeze([
  Object.freeze({
    key: 'mysql',
    label: 'MySQL',
    kind: 'sql' as ConnectionKind,
    mode: 'network' as ConnectionMode,
    defaultPort: 3306,
    urlSchemes: Object.freeze(['mysql://']),
    fields: NETWORK_FIELDS,
    capabilities: SQL_CAPABILITIES,
    databaseKind: 'name' as DatabaseKind,
  }),
  Object.freeze({
    key: 'postgres',
    label: 'PostgreSQL',
    kind: 'sql' as ConnectionKind,
    mode: 'network' as ConnectionMode,
    defaultPort: 5432,
    urlSchemes: Object.freeze(['postgres://', 'postgresql://']),
    fields: Object.freeze({ ...NETWORK_FIELDS, schema: true }),
    capabilities: Object.freeze({ ...SQL_CAPABILITIES, schema: true }),
    databaseKind: 'name' as DatabaseKind,
  }),
  Object.freeze({
    key: 'sqlite',
    label: 'SQLite',
    kind: 'sql' as ConnectionKind,
    mode: 'file' as ConnectionMode,
    urlSchemes: Object.freeze([] as string[]),
    fields: Object.freeze({
      host: true,
      port: false,
      username: false,
      password: false,
      database: false,
      schema: false,
      ssl: false,
      url: false,
    }),
    capabilities: SQL_CAPABILITIES,
    databaseKind: 'name' as DatabaseKind,
  }),
  Object.freeze({
    key: 'mongodb',
    label: 'MongoDB',
    kind: 'document' as ConnectionKind,
    mode: 'network' as ConnectionMode,
    defaultPort: 27017,
    urlSchemes: Object.freeze(['mongodb://', 'mongodb+srv://']),
    fields: NETWORK_FIELDS,
    capabilities: Object.freeze({
      sql: false,
      schema: true,
      rows: true,
      writes: true,
      script: false,
      import: false,
      mongo: true,
      keyspace: false,
      command: false,
    }),
    databaseKind: 'auth' as DatabaseKind,
  }),
  Object.freeze({
    key: 'redis',
    label: 'Redis',
    kind: 'key-value' as ConnectionKind,
    mode: 'network' as ConnectionMode,
    defaultPort: 6379,
    urlSchemes: Object.freeze(['redis://', 'rediss://']),
    fields: NETWORK_FIELDS,
    capabilities: Object.freeze({
      sql: false,
      schema: false,
      rows: false,
      writes: true,
      script: false,
      import: false,
      mongo: false,
      keyspace: true,
      command: true,
    }),
    databaseKind: 'index' as DatabaseKind,
  }),
])

/** 类型键列表，供 JSON Schema 的 enum 使用。 */
export const CONNECTION_TYPE_KEYS: readonly DbType[] = Object.freeze(
  CONNECTION_TYPES.map(entry => entry.key),
)

/** key → 目录项。 */
const TYPES_BY_KEY = new Map<string, TypeDefinition>(
  CONNECTION_TYPES.map(entry => [entry.key, entry]),
)

/** 按 key 查目录项；不认识的 key 返回 undefined。 */
export function findConnectionType(key: unknown): TypeDefinition | undefined {
  return typeof key === 'string' ? TYPES_BY_KEY.get(key) : undefined
}

/** 是否是受支持的类型键。 */
export function isSupportedType(key: unknown): key is DbType {
  return findConnectionType(key) !== undefined
}

/** 某类型的显示名；未知类型回退为 key 本身。 */
export function typeLabel(key: unknown): string {
  return findConnectionType(key)?.label ?? (typeof key === 'string' ? key : '')
}

/** 对外类型信息（每次返回新对象与新数组，调用方改动不会污染目录）。 */
export function typeInfo(entry: TypeDefinition): TypeInfo {
  return {
    key: entry.key,
    label: entry.label,
    kind: entry.kind,
    mode: entry.mode,
    ...(entry.defaultPort === undefined ? {} : { defaultPort: entry.defaultPort }),
    urlSchemes: [...entry.urlSchemes],
    fields: { ...entry.fields },
    capabilities: { ...entry.capabilities },
    databaseKind: entry.databaseKind,
  }
}

/** 全部类型信息（新数组）。 */
export function connectionTypeInfos(): TypeInfo[] {
  return CONNECTION_TYPES.map(typeInfo)
}

/** 允许的 sslMode。 */
export const SSL_MODES = Object.freeze(['disable', 'prefer', 'require', 'verify-full'] as const)

/** sslMode 默认值。 */
export const DEFAULT_SSL_MODE = 'prefer'

/** 允许的颜色标记。 */
export const CONNECTION_COLORS = Object.freeze([
  'default',
  'blue',
  'green',
  'amber',
  'red',
  'purple',
] as const)
