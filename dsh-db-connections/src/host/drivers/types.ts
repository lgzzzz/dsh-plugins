/**
 * 驱动适配器契约：五种数据库共用一套方法，DataService 只依赖这里。
 *
 * 只有 SQL 类型实现 `runStatements`；MongoDB 提供 `mongo`，Redis 提供 `keyspace`，
 * 其余适配器不实现对应可选字段，DataService 据此返回 `UNSUPPORTED_OPERATION`。
 */

import type {
  ColumnMeta,
  DatabaseInfo,
  DbType,
  MongoQueryOperation,
  MongoWriteOperation,
  RedisCommandResult,
  RedisScanResult,
  RedisValue,
  ResultSet,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableFilter,
  TableInfo,
  TableSort,
  TestResult,
} from '../../protocol.ts'

/** 单条 SQL 语句。 */
export interface Statement {
  sql: string
  params?: unknown[]
}

/** 表 / 集合列表选项。 */
export interface ListTablesOptions {
  database?: string
  schema?: string
  like?: string
}

/** 结构查询选项。 */
export interface DescribeOptions {
  database?: string
  schema?: string
  table: string
}

/** 分页查询选项（已由 sql/pagination 生成 SQL）。 */
export interface RunStatementsOptions {
  database?: string
  schema?: string
  statements: Statement[]
  useTransaction: boolean
  stopOnError: boolean
  maxRows: number
  timeoutMs: number
  /**
   * 单次执行累计影响行数上限（由宿主侧传入，MySQL / PostgreSQL / SQLite 均已实现）。
   *
   * 语义按事务模式分两条：
   * - `useTransaction:true`：每执行一条就累计驱动回报的真实影响行数，超限立即回滚并抛
   *   `MULTI_ROW_AFFECTED`（库内不留下本次变更）；
   * - `useTransaction:false`：已经提交、无法回滚，必须在执行**前**拦截：MySQL /
   *   PostgreSQL 用 `SELECT COUNT(*)` 估算单表 UPDATE / DELETE、`INSERT … VALUES / SELECT`，
   *   估算不出来就 fail-closed 拒绝；SQLite 没有可靠估算手段，写语句一律拒绝。
   * 只读请求不传该字段；未实现该字段的适配器（MongoDB / Redis）忽略它即可，不应报错。
   */
  maxAffectedRows?: number
  /** 在数据库级只读事务里执行（PG `READ ONLY` / MySQL `READ ONLY`），只读查询必须传。 */
  readOnly?: boolean
  signal?: AbortSignal
}

/** MongoDB 读操作选项。 */
export interface MongoReadOptions extends MongoQueryOperation {
  database: string
  maxRows: number
  timeoutMs: number
  signal?: AbortSignal
}

/** MongoDB 写操作选项。 */
export interface MongoWriteOptions extends MongoWriteOperation {
  database: string
  timeoutMs: number
  signal?: AbortSignal
}

/** Redis 写操作种类。 */
export type RedisWriteOp =
  | 'set'
  | 'hashSet'
  | 'hashDel'
  | 'listPush'
  | 'listSet'
  | 'listRemove'
  | 'setAdd'
  | 'setRemove'
  | 'zsetAdd'
  | 'zsetRemove'
  | 'expire'
  | 'persist'
  | 'del'
  | 'rename'
  | 'copy'

/** Redis 写操作参数。 */
export interface RedisWriteOptions {
  database?: string
  op: RedisWriteOp
  key: string
  field?: string
  value?: string
  score?: number
  index?: number
  count?: number
  side?: 'left' | 'right'
  ttlMs?: number
  newKey?: string
  timeoutMs: number
}

/** Redis SCAN 选项。 */
export interface RedisScanOptions {
  database?: string
  pattern: string
  cursor: string
  count: number
}

/** Redis 单键读取选项。 */
export interface RedisGetOptions {
  database?: string
  key: string
  cursor?: string
  count?: number
}

/** Redis 命令选项。 */
export interface RedisCommandOptions {
  database?: string
  tokens: string[]
  timeoutMs: number
  signal?: AbortSignal
}

/** MongoDB 能力。 */
export interface MongoOps {
  find(options: MongoReadOptions): Promise<ResultSet>
  aggregate(options: MongoReadOptions): Promise<ResultSet>
  count(options: MongoReadOptions): Promise<number>
  distinct(options: MongoReadOptions): Promise<unknown[]>
  write(options: MongoWriteOptions): Promise<{ matched: number; modified: number; inserted: number; deleted: number }>
}

/** Redis 键空间能力。 */
export interface KeyspaceOps {
  scan(options: RedisScanOptions): Promise<RedisScanResult>
  get(options: RedisGetOptions): Promise<RedisValue>
  command(options: RedisCommandOptions): Promise<RedisCommandResult>
  write(options: RedisWriteOptions): Promise<{ affected: number }>
}

/** 一种数据库的适配器。 */
export interface DriverAdapter {
  readonly type: DbType
  test(signal?: AbortSignal): Promise<TestResult>
  listDatabases(): Promise<DatabaseInfo[]>
  listSchemas(database?: string): Promise<SchemaInfo[]>
  listTables(options: ListTablesOptions): Promise<TableInfo[]>
  describe(options: DescribeOptions): Promise<TableDescription>
  runStatements(options: RunStatementsOptions): Promise<StatementResult[]>
  close(): Promise<void>
  mongo?: MongoOps
  keyspace?: KeyspaceOps
}

/** 驱动懒加载钩子：测试可注入假实现。 */
export interface DriverDeps {
  /** 加载 mysql2/promise 模块。 */
  loadMysql?: () => Promise<unknown>
  /** 加载 pg 模块。 */
  loadPg?: () => Promise<unknown>
  /** 加载 pg-cursor 模块。 */
  loadPgCursor?: () => Promise<unknown>
  /** 加载 mongodb 模块。 */
  loadMongo?: () => Promise<unknown>
  /** 加载 ioredis 模块。 */
  loadRedis?: () => Promise<unknown>
  /** 创建 SQLite worker。 */
  createSqliteWorker?: (options: { file: string; readOnly: boolean }) => SqliteWorkerLike
  /** 时钟（毫秒）。 */
  now?: () => number
}

/** SQLite worker 的最小契约（便于测试替换）。 */
export interface SqliteWorkerLike {
  request(message: Record<string, unknown>, timeoutMs: number): Promise<unknown>
  terminate(): Promise<void>
  /** 实例自行失效（退出 / 崩溃）时回调；真实 worker 提供，测试替身可省略。 */
  onLost?: (listener: (error: Error) => void) => void
}

/** 表引用：库 / schema / 表名。 */
export interface TableRef {
  database?: string
  schema?: string
  table: string
}

/** 分页查询条件。 */
export interface PageQuery {
  filters: TableFilter[]
  sort?: TableSort
  limit: number
  offset: number
}

/** 列元数据辅助类型。 */
export type Columns = ColumnMeta[]
