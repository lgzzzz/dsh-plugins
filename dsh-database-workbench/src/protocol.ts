/**
 * 插件两端共用的契约：连接类型、结果信封、HTTP 形状与上限常量。
 *
 * 只放类型与常量，不放运行时逻辑：host 半部直接 import，浏览器半部由 tsdown 内联。
 */

/** 支持的连接类型。 */
export type DbType = 'mysql' | 'postgres' | 'sqlite' | 'mongodb' | 'redis'

/** 连接类型族：SQL / 文档 / 键值。 */
export type ConnectionKind = 'sql' | 'document' | 'key-value'

/** 连接模式：网络或本地文件。 */
export type ConnectionMode = 'network' | 'file'

/** TLS 校验方式。 */
export type SslMode = 'disable' | 'prefer' | 'require' | 'verify-full'

/** 连接颜色标记。 */
export type ConnectionColor = 'default' | 'blue' | 'green' | 'amber' | 'red' | 'purple'

/** `database` 字段语义：库名 / MongoDB 认证库 / Redis 库编号。 */
export type DatabaseKind = 'name' | 'auth' | 'index'

/** 排序方向。 */
export type SortDirection = 'asc' | 'desc'

/** 表格筛选运算符。 */
export type FilterOperator =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'LIKE'
  | 'IS NULL'
  | 'IS NOT NULL'

/** 某类型适用哪些表单字段。 */
export interface TypeFields {
  host: boolean
  port: boolean
  username: boolean
  password: boolean
  database: boolean
  schema: boolean
  ssl: boolean
  url: boolean
}

/** 某类型支持哪些能力。 */
export interface TypeCapabilities {
  sql: boolean
  schema: boolean
  rows: boolean
  writes: boolean
  script: boolean
  import: boolean
  mongo: boolean
  keyspace: boolean
  command: boolean
}

/** 类型目录项（`/state` 与 `db_connection_types` 共用）。 */
export interface TypeInfo {
  key: DbType
  label: string
  kind: ConnectionKind
  mode: ConnectionMode
  defaultPort?: number
  urlSchemes: readonly string[]
  fields: TypeFields
  capabilities: TypeCapabilities
  databaseKind: DatabaseKind
}

/** 脱敏后的连接视图：永不包含 `password`。 */
export interface ConnectionView {
  id: string
  name: string
  type: string
  supported: boolean
  typeLabel: string
  kind: ConnectionKind | 'unsupported'
  host?: string
  port?: number
  username?: string
  hasPassword: boolean
  database?: string
  schema?: string
  sslMode?: SslMode
  url?: string
  notes?: string
  allowWrites: boolean
  color: ConnectionColor
  endpoint: string
  createdAt: string
  updatedAt: string
  /** SQLite 连接指向一个已经存在的数据库文件（不是本插件新建的）。 */
  externalFile?: boolean
}

/** 落盘记录（含明文密码；只在 host 内部流转）。 */
export interface ConnectionRecord {
  id: string
  name: string
  type: string
  host?: string
  port?: number
  username?: string
  password?: string
  database?: string
  schema?: string
  sslMode?: SslMode
  url?: string
  notes?: string
  allowWrites: boolean
  color: ConnectionColor
  createdAt: string
  updatedAt: string
  /** 旧字段：读取时迁移为 `allowWrites:false`，下次写入时丢弃。 */
  readOnly?: boolean
}

/** 连接测试结果。 */
export interface TestResult {
  serverVersion: string
  latencyMs: number
  database?: string
}

/** 列元数据。 */
export interface ColumnMeta {
  name: string
  dataType: string
  nullable?: boolean
}

/** 查询结果信封（行以数组返回）。 */
export interface ResultSet {
  columns: ColumnMeta[]
  rows: unknown[][]
  rowCount: number
  truncated: boolean
  durationMs: number
  affectedRows?: number
  warnings?: string[]
  hasMore?: boolean
}

/** 导入时某一行失败的原因（行号是源文件行号）。 */
export interface ImportRowError {
  row: number
  message: string
}

/**
 * 导入结果（宿主 `data.importRows` 与客户端 `ImportResponse` 共用，契约 B5）。
 *
 * 字段形状与宿主实际返回一致：`errors` 只返回前 100 条，`errorsTruncated`
 * 表示还有未返回的错误，`errorCount` 是包含被截断部分的全部错误条数
 * （没有错误时宿主不下发这两个字段）。
 * `preview` 只在 `dryRun` 时出现。
 */
export interface ImportResult {
  columns: string[]
  total: number
  inserted?: number
  preview?: unknown[][]
  errors?: ImportRowError[]
  /** `errors` 被截断（还有未返回的错误）。 */
  errorsTruncated?: true
  /** 全部错误条数，含未出现在 `errors` 里的部分。 */
  errorCount?: number
}

/** 表 / 视图 / 集合。 */
export interface TableInfo {
  name: string
  kind: 'table' | 'view' | 'collection'
  schema?: string
  database?: string
}

/** 列定义。 */
export interface ColumnInfo {
  name: string
  dataType: string
  nullable: boolean
  defaultValue: unknown
  key: string | null
  extra?: string
  comment?: string
  position: number
}

/** 索引定义。 */
export interface IndexInfo {
  name: string
  unique: boolean
  primary: boolean
  columns: string[]
}

/** 外键定义。 */
export interface ForeignKeyInfo {
  name: string
  columns: string[]
  refTable: string
  refColumns: string[]
}

/** 表 / 集合结构。 */
export interface TableDescription {
  columns: ColumnInfo[]
  indexes: IndexInfo[]
  foreignKeys: ForeignKeyInfo[]
  options?: Record<string, unknown>
  collection?: { count?: number; sample?: unknown }
}

/** 库信息。 */
export interface DatabaseInfo {
  name: string
}

/** Schema 信息。 */
export interface SchemaInfo {
  name: string
}

/** 脚本里单条语句的执行结果。 */
export interface StatementResult {
  index: number
  statementClass?: string
  ok: boolean
  affectedRows?: number
  columns?: ColumnMeta[]
  rows?: unknown[][]
  rowCount?: number
  truncated?: boolean
  /** 因行数或字节上限提前停止读取（隐式多返回一行或字节预算耗尽）。 */
  hasMore?: boolean
  error?: { code?: string; message: string }
  durationMs: number
}

/**
 * 脚本 / 单语句执行的返回载荷（契约 A）。
 *
 * `failedCount > 0` 时信封为 `ok:false` + `code: SCRIPT_PARTIAL_FAILURE`，
 * 但仍保留 `statements` / `results`，客户端可逐条渲染真实结果。
 */
export interface ScriptRunPayload {
  statements: { index: number; statementClass: string; sql: string }[]
  results?: StatementResult[]
  useTransaction?: boolean
  /** 失败语句条数：0 表示全部成功。 */
  failedCount: number
  /** 是否真的发生过事务回滚（有事务且至少一条失败）。 */
  rolledBack: boolean
  /** 回滚不可靠时为 true：MySQL 下 DDL 会隐式提交，或本来就没开事务。 */
  irreversible?: boolean
}

/** Redis 键概要。 */
export interface RedisKeyInfo {
  key: string
  type: string
  ttlMs: number
}

/** Redis SCAN 结果。 */
export interface RedisScanResult {
  keys: RedisKeyInfo[]
  cursor: string
  scanned: number
  finished: boolean
}

/** Redis 单键值。 */
export interface RedisValue {
  key: string
  type: string
  ttlMs: number
  length: number
  value: unknown
  truncated: boolean
  cursor?: string
}

/** Redis 命令执行结果。 */
export interface RedisCommandResult {
  reply: unknown
  class: 'read' | 'write' | 'dangerous'
  durationMs: number
}

/** MongoDB 读操作。 */
export interface MongoQueryOperation {
  op: 'find' | 'aggregate' | 'count' | 'distinct'
  collection: string
  filter?: Record<string, unknown>
  projection?: Record<string, unknown>
  sort?: Record<string, number>
  skip?: number
  limit?: number
  pipeline?: unknown[]
  field?: string
}

/** MongoDB 写操作。 */
export interface MongoWriteOperation {
  op:
    | 'insertOne'
    | 'insertMany'
    | 'updateOne'
    | 'updateMany'
    | 'replaceOne'
    | 'deleteOne'
    | 'deleteMany'
  collection: string
  document?: Record<string, unknown>
  documents?: Record<string, unknown>[]
  filter?: Record<string, unknown>
  update?: Record<string, unknown>
  upsert?: boolean
}

/** 查询历史条目。 */
export interface HistoryEntry {
  id: string
  connectionId: string
  connectionName: string
  database?: string
  schema?: string
  kind: 'sql' | 'mongo' | 'redis-command'
  text: string
  startedAt: string
  durationMs: number
  rowCount: number
  ok: boolean
  errorCode?: string
  /** 文本超过历史长度上限被截断：`text` 末尾已加截断标记。 */
  truncated?: boolean
}

/** 表格筛选条件。 */
export interface TableFilter {
  column: string
  operator: FilterOperator
  value?: string
}

/** 表格排序条件。 */
export interface TableSort {
  column: string
  direction: SortDirection
}

/** 全局上限：host 与 client 共用同一份数字。 */
export const LIMITS = {
  /** 最多保存的连接数。 */
  maxConnections: 200,
  /** 工具默认返回行数。 */
  toolDefaultRows: 100,
  /** 工具单次最多返回行数。 */
  toolMaxRows: 1000,
  /** 界面单次最多返回行数。 */
  uiMaxRows: 5000,
  /** 默认查询超时（毫秒）。 */
  defaultTimeoutMs: 30000,
  /** 查询超时上限（毫秒）。 */
  maxTimeoutMs: 300000,
  /** 单次结果序列化后的字节上限。 */
  maxResultBytes: 8 * 1024 * 1024,
  /** 单个单元格字符上限。 */
  maxCellChars: 64 * 1024,
  /** 二进制预览保留的字节数。 */
  binaryPreviewBytes: 4096,
  /** 查询历史条数上限。 */
  historyLimit: 500,
  /** 历史里单条 SQL 的字符上限。 */
  historyTextChars: 8192,
  /** Redis 单次 SCAN 返回键数上限。 */
  redisScanMaxKeys: 500,
  /** Redis 单值最多展示的成员 / 字段 / 元素数。 */
  redisValueMaxItems: 200,
  /** Redis stream 最多展示的条目数。 */
  redisStreamMaxItems: 100,
  /** 导入文本字节上限。 */
  importMaxBytes: 8 * 1024 * 1024,
  /** 导入行数上限。 */
  importMaxRows: 50000,
  /** 导入每批行数。 */
  importBatchSize: 500,
  /** 单次导出最多拉取行数。 */
  exportMaxRows: 20000,
  /** 可选的表格分页大小。 */
  pageSizes: [50, 100, 200, 500] as readonly number[],
  /** 默认分页大小。 */
  defaultPageSize: 100,
} as const
