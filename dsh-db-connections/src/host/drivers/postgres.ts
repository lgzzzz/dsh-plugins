/**
 * PostgreSQL 适配器（pg + pg-cursor）。
 *
 * - 一个连接适配器按数据库懒建多个 `pg.Pool`，最多同时保留 {@link MAX_POOLS} 个库的池；
 * - 读语句（SELECT / SHOW / …）用 `pg-cursor` 的命名游标以 `rowMode: 'array'` 流式读取，
 *   取到 `maxRows + 1` 行就停止，不把整张表读进内存；
 * - 写语句走参数化的 `client.query({ text, values })`，结果只回报影响行数；
 * - 列类型来自行描述里的 `dataTypeID`，用本地 OID 表映射成类型名，未知类型显示为 `oid:<n>`。
 */

import type {
  ColumnInfo,
  ColumnMeta,
  ConnectionRecord,
  DatabaseInfo,
  ForeignKeyInfo,
  IndexInfo,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { DbError } from '../errors.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { buildResult } from '../serialize.ts'
import { firstKeyword } from '../sql/tokenize.ts'
import { resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import { isTlsUnsupportedError } from './ssl.ts'
import type {
  DescribeOptions,
  DriverAdapter,
  DriverDeps,
  ListTablesOptions,
  RunStatementsOptions,
} from './types.ts'

/** 默认库名：连接没填数据库时 PostgreSQL 仍要求指定一个库。 */
const DEFAULT_DATABASE = 'postgres'

/** 同时保留的连接池上限（每个库一个池，超出按最近最少使用淘汰）。 */
const MAX_POOLS = 4

/** 每次向游标索取的最大行数：分批读取，避免一次性把结果集读进内存。 */
const CURSOR_BATCH_ROWS = 500

/** 驱动缺失时的统一提示。 */
const DRIVER_MISSING = '缺少 pg 驱动：在插件仓库根目录执行 pnpm install 后重试'

/** pg-cursor 的模块说明符；用变量形式导入，避免依赖它并不存在的类型声明。 */
const PG_CURSOR_SPECIFIER: string = 'pg-cursor'

/** 读语句首关键字：只有这些语句用游标取行（其余一律按写语句执行）。 */
const READ_KEYWORDS = new Set(['SELECT', 'SHOW', 'EXPLAIN', 'VALUES', 'TABLE', 'WITH'])

/** PostgreSQL 内置类型的 OID → 展示名；数组类型以 `[]` 结尾。 */
const PG_TYPE_NAMES: ReadonlyMap<number, string> = new Map<number, string>([
  [16, 'bool'],
  [17, 'bytea'],
  [18, 'char'],
  [19, 'name'],
  [20, 'int8'],
  [21, 'int2'],
  [22, 'int2vector'],
  [23, 'int4'],
  [24, 'regproc'],
  [25, 'text'],
  [26, 'oid'],
  [27, 'tid'],
  [28, 'xid'],
  [29, 'cid'],
  [30, 'oidvector'],
  [114, 'json'],
  [142, 'xml'],
  [194, 'pg_node_tree'],
  [199, 'json[]'],
  [600, 'point'],
  [601, 'lseg'],
  [602, 'path'],
  [603, 'box'],
  [604, 'polygon'],
  [628, 'line'],
  [650, 'cidr'],
  [651, 'cidr[]'],
  [700, 'float4'],
  [701, 'float8'],
  [705, 'unknown'],
  [718, 'circle'],
  [790, 'money'],
  [791, 'money[]'],
  [829, 'macaddr'],
  [869, 'inet'],
  [1000, 'bool[]'],
  [1001, 'bytea[]'],
  [1002, 'char[]'],
  [1003, 'name[]'],
  [1005, 'int2[]'],
  [1006, 'int2vector[]'],
  [1007, 'int4[]'],
  [1008, 'regproc[]'],
  [1009, 'text[]'],
  [1014, 'bpchar[]'],
  [1015, 'varchar[]'],
  [1016, 'int8[]'],
  [1017, 'point[]'],
  [1018, 'lseg[]'],
  [1019, 'path[]'],
  [1020, 'box[]'],
  [1021, 'float4[]'],
  [1022, 'float8[]'],
  [1028, 'oid[]'],
  [1033, 'aclitem'],
  [1034, 'aclitem[]'],
  [1040, 'macaddr[]'],
  [1041, 'inet[]'],
  [1042, 'bpchar'],
  [1043, 'varchar'],
  [1082, 'date'],
  [1083, 'time'],
  [1114, 'timestamp'],
  [1115, 'timestamp[]'],
  [1182, 'date[]'],
  [1183, 'time[]'],
  [1184, 'timestamptz'],
  [1185, 'timestamptz[]'],
  [1186, 'interval'],
  [1187, 'interval[]'],
  [1231, 'numeric[]'],
  [1266, 'timetz'],
  [1270, 'timetz[]'],
  [1560, 'bit'],
  [1561, 'bit[]'],
  [1562, 'varbit'],
  [1563, 'varbit[]'],
  [1700, 'numeric'],
  [1790, 'refcursor'],
  [2202, 'regprocedure'],
  [2203, 'regoper'],
  [2204, 'regoperator'],
  [2205, 'regclass'],
  [2206, 'regtype'],
  [2249, 'record'],
  [2287, 'record[]'],
  [2950, 'uuid'],
  [2951, 'uuid[]'],
  [2970, 'txid_snapshot'],
  [3220, 'pg_lsn'],
  [3614, 'tsvector'],
  [3615, 'tsquery'],
  [3734, 'regconfig'],
  [3769, 'regdictionary'],
  [3802, 'jsonb'],
  [3807, 'jsonb[]'],
  [3904, 'int4range'],
  [3905, 'int4range[]'],
  [3906, 'numrange'],
  [3907, 'numrange[]'],
  [3908, 'tsrange'],
  [3909, 'tsrange[]'],
  [3910, 'tstzrange'],
  [3911, 'tstzrange[]'],
  [3912, 'daterange'],
  [3913, 'daterange[]'],
  [3926, 'int8range'],
  [3927, 'int8range[]'],
  [4072, 'jsonpath'],
  [4073, 'jsonpath[]'],
  [4089, 'regnamespace'],
  [4096, 'regrole'],
])

/** 列结构查询：别名直接对应 {@link ColumnInfo} 的字段名。 */
const COLUMNS_SQL = `
SELECT
  a.attname AS "name",
  pg_catalog.format_type(a.atttypid, a.atttypmod) AS "dataType",
  NOT a.attnotnull AS "nullable",
  pg_catalog.pg_get_expr(d.adbin, d.adrelid) AS "defaultValue",
  CASE WHEN pki.indexrelid IS NULL THEN NULL ELSE 'PRI' END AS "key",
  pg_catalog.col_description(a.attrelid, a.attnum) AS "comment",
  a.attnum AS "position"
FROM pg_catalog.pg_attribute a
JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
LEFT JOIN pg_catalog.pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
LEFT JOIN pg_catalog.pg_index pki
  ON pki.indrelid = a.attrelid AND pki.indisprimary AND a.attnum = ANY (pki.indkey)
WHERE n.nspname = $1
  AND c.relname = $2
  AND a.attnum > 0
  AND NOT a.attisdropped
ORDER BY a.attnum
`

/** 索引结构查询：按索引列顺序展开，同一索引的多列由上层聚合。 */
const INDEXES_SQL = `
SELECT
  ic.relname AS "name",
  i.indisunique AS "unique",
  i.indisprimary AS "primary",
  COALESCE(a.attname, pg_catalog.pg_get_indexdef(i.indexrelid, k.ord::integer, true)) AS "column"
FROM pg_catalog.pg_index i
JOIN pg_catalog.pg_class ic ON ic.oid = i.indexrelid
JOIN pg_catalog.pg_class tc ON tc.oid = i.indrelid
JOIN pg_catalog.pg_namespace n ON n.oid = tc.relnamespace
JOIN LATERAL unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON TRUE
LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
WHERE n.nspname = $1
  AND tc.relname = $2
ORDER BY ic.relname, k.ord
`

/** 外键结构查询：三张 information_schema 视图按约束名聚合。 */
const FOREIGN_KEYS_SQL = `
SELECT
  tc.constraint_name AS "name",
  kcu.column_name AS "column",
  ccu.table_name AS "refTable",
  ccu.column_name AS "refColumn"
FROM information_schema.table_constraints tc
JOIN information_schema.key_column_usage kcu
  ON kcu.constraint_catalog = tc.constraint_catalog
 AND kcu.constraint_schema = tc.constraint_schema
 AND kcu.constraint_name = tc.constraint_name
JOIN information_schema.constraint_column_usage ccu
  ON ccu.constraint_catalog = tc.constraint_catalog
 AND ccu.constraint_schema = tc.constraint_schema
 AND ccu.constraint_name = tc.constraint_name
WHERE tc.constraint_type = 'FOREIGN KEY'
  AND tc.table_schema = $1
  AND tc.table_name = $2
ORDER BY tc.constraint_name, kcu.ordinal_position, ccu.column_name
`

/** 表类型查询：只取 information_schema 里的 `table_type`。 */
const TABLE_TYPE_SQL = `
SELECT table_type AS "tableType"
FROM information_schema.tables
WHERE table_schema = $1 AND table_name = $2
`

/** pg 模块里 Pool 构造函数的最小形状。 */
interface PgModuleLike {
  Pool: new (config: Record<string, unknown>) => any
}

/** pg-cursor 的最小形状：只声明适配器用到的成员。 */
interface PgCursorLike {
  /** 读取接下来的若干行（不传回调时返回 Promise）。 */
  read(rows: number): Promise<unknown[][]>
  /** 关闭服务端 portal。 */
  close(): Promise<void>
  /** 结果对象；`fields` 由行描述填充。 */
  _result?: { fields?: unknown }
}

/** pg-cursor 构造函数形状。 */
type PgCursorConstructor = new (text: string, values: unknown[], config: Record<string, unknown>) => PgCursorLike

/** 一个库的连接池条目：带在途借出计数，淘汰时等排空再关。 */
interface PgPoolEntry {
  pool: any
  /** 该池是否按 TLS 建的；prefer 回落明文后置 false。 */
  tls: boolean
  /** 已借出、尚未释放的连接数。 */
  active: number
  /** 已从 `pools` 摘除，正在等排空。 */
  draining: boolean
  /** 排空后结束池的 promise（retire 时创建）。 */
  closed?: Promise<void>
  /** 排空时触发结束的钩子。 */
  onDrained?: () => void
}

/**
 * OID → 类型展示名。
 * @param oid 行描述里的 `dataTypeID`。
 * @returns 内置类型名、数组类型名（如 `int4[]`），未知类型返回 `oid:<n>`。
 */
export function pgTypeName(oid: number): string {
  return PG_TYPE_NAMES.get(oid) ?? `oid:${oid}`
}

/**
 * 把 pg 结果字段转成列元数据。
 * @param fields 游标 / 查询结果里的行描述字段数组。
 * @returns 列名与类型名；行描述不带可空信息，统一按可空处理。
 */
export function columnsFromPgFields(fields: unknown): ColumnMeta[] {
  if (!Array.isArray(fields)) return []
  return fields.map((field, index) => {
    const item = (typeof field === 'object' && field !== null ? field : {}) as {
      name?: unknown
      dataTypeID?: unknown
    }
    const oid = typeof item.dataTypeID === 'number' ? item.dataTypeID : 0
    return {
      name: typeof item.name === 'string' && item.name !== '' ? item.name : `column_${index + 1}`,
      dataType: pgTypeName(oid),
      nullable: true,
    }
  })
}

/**
 * 取模块的默认导出：ESM 互操作下 `pg` 的 `{ Pool }` 与 `pg-cursor` 的 Cursor 类都在 `default` 上。
 * @param loaded 动态导入得到的模块命名空间。
 * @returns 默认导出；没有默认导出时原样返回。
 */
function moduleDefault(loaded: unknown): unknown {
  if (typeof loaded === 'object' && loaded !== null) {
    const candidate = (loaded as { default?: unknown }).default
    if (candidate !== undefined && candidate !== null) return candidate
  }
  return loaded
}

/**
 * 把异常压成一行文本，作为 {@link DbError.detail}。
 * @param error 任意异常。
 * @returns 错误消息。
 */
function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 是否为返回行的读语句。
 * @param sql 原始 SQL 文本（允许前导注释与空白）。
 * @returns 首关键字属于读语句集合时为 true。
 */
function isReadStatement(sql: string): boolean {
  return READ_KEYWORDS.has(firstKeyword(sql))
}

/**
 * 是否已收到中止信号。
 *
 * 包成函数而不是就地比较 `signal?.aborted === true`：后者在 `throw` 之后会把
 * `aborted` 的类型窄化成 `false`，后续同一函数里的检查会被 TS 判定为永不成立。
 * @param signal 中止信号。
 * @returns 已中止时为 true。
 */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

/**
 * 把列查询结果转成 {@link ColumnInfo} 列表。
 * @param rows 列查询返回的对象行（别名与 ColumnInfo 字段一致）。
 * @returns 列定义列表，按 `position`（即 attnum）顺序。
 */
function columnInfosOf(rows: readonly Record<string, unknown>[]): ColumnInfo[] {
  return rows.map((row, index) => {
    const rawPosition = row.position
    const position = typeof rawPosition === 'number' ? rawPosition : Number(rawPosition ?? index + 1)
    return {
      name: String(row.name ?? ''),
      dataType: String(row.dataType ?? ''),
      nullable: row.nullable === true,
      defaultValue: row.defaultValue ?? null,
      key: typeof row.key === 'string' && row.key !== '' ? row.key : null,
      ...(typeof row.comment === 'string' && row.comment !== '' ? { comment: row.comment } : {}),
      position: Number.isFinite(position) ? position : index + 1,
    }
  })
}

/**
 * 把索引查询结果按索引名聚合成 {@link IndexInfo} 列表。
 * @param rows 索引查询返回的对象行（同一索引的多列各占一行）。
 * @returns 索引定义列表。
 */
function indexInfosOf(rows: readonly Record<string, unknown>[]): IndexInfo[] {
  const entries = new Map<string, IndexInfo>()
  for (const row of rows) {
    const name = String(row.name ?? '')
    if (name === '') continue
    let entry = entries.get(name)
    if (entry === undefined) {
      entry = { name, unique: row.unique === true, primary: row.primary === true, columns: [] }
      entries.set(name, entry)
    }
    const column = row.column
    if (typeof column === 'string' && column !== '') entry.columns.push(column)
  }
  return [...entries.values()]
}

/**
 * 把外键查询结果按约束名聚合成 {@link ForeignKeyInfo} 列表。
 *
 * `constraint_column_usage` 不带列序号，跨表 join 出的行数会互相叉乘，
 * 这里按出现顺序去重：单列外键精确，复合外键保留被引用列的集合。
 * @param rows 外键查询返回的对象行（同一约束的多列各占一行）。
 * @returns 外键定义列表。
 */
function foreignKeyInfosOf(rows: readonly Record<string, unknown>[]): ForeignKeyInfo[] {
  const entries = new Map<string, ForeignKeyInfo>()
  for (const row of rows) {
    const name = String(row.name ?? '')
    if (name === '') continue
    let entry = entries.get(name)
    if (entry === undefined) {
      entry = { name, columns: [], refTable: String(row.refTable ?? ''), refColumns: [] }
      entries.set(name, entry)
    }
    const column = row.column
    if (typeof column === 'string' && column !== '' && !entry.columns.includes(column)) {
      entry.columns.push(column)
    }
    const refColumn = row.refColumn
    if (typeof refColumn === 'string' && refColumn !== '' && !entry.refColumns.includes(refColumn)) {
      entry.refColumns.push(refColumn)
    }
  }
  return [...entries.values()]
}

/**
 * 创建 PostgreSQL 适配器。
 * @param record 连接记录（含明文密码，只在 host 内部流转）。
 * @param deps 驱动懒加载钩子与时钟，测试可注入假实现。
 * @returns 实现 {@link DriverAdapter} 的适配器。
 */
export function createPostgresAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  const endpoint = resolveNetworkEndpoint(record)
  const now = deps.now ?? Date.now
  /** database → 连接池条目；迭代顺序即淘汰顺序（最近使用会重新插到末尾）。 */
  const pools = new Map<string, PgPoolEntry>()
  /** prefer 已经回落成明文的库：后续重建池不再先试 TLS。 */
  const plainFallback = new Set<string>()
  let pgModulePromise: Promise<PgModuleLike> | undefined
  let cursorClassPromise: Promise<PgCursorConstructor> | undefined
  let closed = false

  /**
   * 解析目标库名。
   * @param requested 调用方显式指定的库。
   * @returns 显式库 → 连接记录里的库 → `postgres`。
   */
  const databaseOf = (requested?: string): string => requested ?? endpoint.database ?? DEFAULT_DATABASE

  /**
   * sslMode → pg 的 ssl 选项。
   * @param useTls 本次建池是否走 TLS（prefer 回落明文后为 false）。
   * @returns disable / 回落明文时为 false；verify-full 校验证书（含主机名），其余只加密。
   */
  const sslOptions = (useTls: boolean): false | { rejectUnauthorized: boolean } => {
    if (!useTls) return false
    return { rejectUnauthorized: endpoint.sslMode === 'verify-full' }
  }

  /**
   * 懒加载 pg 模块；失败转成 `DRIVER_UNAVAILABLE`，且不缓存失败结果。
   * @returns 含 `Pool` 构造函数的模块对象。
   */
  const loadPg = async (): Promise<PgModuleLike> => {
    if (pgModulePromise === undefined) {
      pgModulePromise = (async () => {
        try {
          const loaded = deps.loadPg !== undefined ? await deps.loadPg() : await import('pg')
          const module = moduleDefault(loaded) as { Pool?: unknown } | undefined
          const Pool = module?.Pool
          if (typeof Pool !== 'function') throw new Error('pg 模块缺少 Pool 导出')
          return { Pool: Pool as PgModuleLike['Pool'] }
        } catch (error) {
          throw new DbError('DRIVER_UNAVAILABLE', DRIVER_MISSING, { detail: errorDetail(error) })
        }
      })()
      // 失败后清空缓存，下次调用可以重试（例如用户刚装好依赖）。
      pgModulePromise.catch(() => {
        pgModulePromise = undefined
      })
    }
    return await pgModulePromise
  }

  /**
   * 懒加载 pg-cursor 的 Cursor 类；失败转成 `DRIVER_UNAVAILABLE`。
   * @returns Cursor 构造函数（默认导出）。
   */
  const loadCursor = async (): Promise<PgCursorConstructor> => {
    if (cursorClassPromise === undefined) {
      cursorClassPromise = (async () => {
        try {
          const loaded: unknown = deps.loadPgCursor !== undefined
            ? await deps.loadPgCursor()
            : await import(PG_CURSOR_SPECIFIER)
          const candidate = moduleDefault(loaded)
          if (typeof candidate !== 'function') throw new Error('pg-cursor 模块缺少 Cursor 导出')
          return candidate as PgCursorConstructor
        } catch (error) {
          throw new DbError('DRIVER_UNAVAILABLE', DRIVER_MISSING, { detail: errorDetail(error) })
        }
      })()
      cursorClassPromise.catch(() => {
        cursorClassPromise = undefined
      })
    }
    return await cursorClassPromise
  }

  /** 结束一个池，错误只吞掉（淘汰失败不应影响调用方）。 */
  const endEntry = async (entry: PgPoolEntry): Promise<void> => {
    try {
      await entry.pool.end()
    } catch {
      // 池已结束或连接异常时忽略。
    }
  }

  /**
   * 摘除并退役一个池：在途任务归零后才结束，不打断正在执行的查询。
   * @param database 库名。
   * @param entry 池条目。
   * @returns 池结束（或在途归零后结束）的 promise。
   */
  const retireEntry = (database: string, entry: PgPoolEntry): Promise<void> => {
    if (pools.get(database) === entry) pools.delete(database)
    entry.draining = true
    if (entry.closed === undefined) {
      entry.closed = new Promise<void>(resolve => {
        const finish = (): void => {
          void endEntry(entry).then(resolve, resolve)
        }
        if (entry.active === 0) finish()
        else entry.onDrained = finish
      })
    }
    return entry.closed
  }

  /** 归还一个借出名额；若池已退役且排空则结束它。 */
  const releaseEntry = (entry: PgPoolEntry): void => {
    entry.active = Math.max(0, entry.active - 1)
    if (entry.draining && entry.active === 0 && entry.onDrained !== undefined) {
      const finish = entry.onDrained
      entry.onDrained = undefined
      finish()
    }
  }

  /**
   * 取（或懒建）目标库的连接池。
   * @param database 目标库名。
   * @returns pg.Pool 实例；已关闭或创建失败时抛 DbError。
   */
  const getPool = async (database: string): Promise<PgPoolEntry> => {
    const cached = pools.get(database)
    if (cached !== undefined) {
      // 刷新 LRU 位置：Map 的插入顺序就是淘汰顺序。
      pools.delete(database)
      pools.set(database, cached)
      return cached
    }
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    const pg = await loadPg()
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    let pool: any
    try {
      const useTls = endpoint.sslMode !== 'disable' && !plainFallback.has(database)
      pool = new pg.Pool({
        host: endpoint.host,
        port: endpoint.port,
        user: endpoint.username,
        password: endpoint.password,
        database,
        ssl: sslOptions(useTls),
        max: 4,
        connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
        idleTimeoutMillis: 30000,
      })
    } catch (error) {
      throw wrapDriverError(error)
    }
    if (typeof pool?.on === 'function') {
      // 空闲连接出错时 pg 会在池上抛 error；没有监听器会直接拖垮进程。
      pool.on('error', () => {
        // 具体错误由下次取连接时的查询感知。
      })
    }
    const entry: PgPoolEntry = {
      pool,
      tls: endpoint.sslMode !== 'disable' && !plainFallback.has(database),
      active: 0,
      draining: false,
    }
    pools.set(database, entry)
    while (pools.size > MAX_POOLS) {
      const oldest = pools.keys().next()
      if (oldest.done === true) break
      const entryToRetire = pools.get(oldest.value)
      if (entryToRetire === undefined) {
        pools.delete(oldest.value)
        continue
      }
      // 淘汰在途池不打断查询：摘出 Map 后等 active 归零再 end。
      void retireEntry(oldest.value, entryToRetire)
    }
    return entry
  }

  /**
   * 从目标库的连接池借一条连接；prefer 遇到「服务器不支持 TLS」时回落明文一次。
   * @param database 目标库名。
   * @returns 连接与幂等的释放函数（`destroy` 时销毁连接，不回池）。
   */
  const connectClient = async (
    database: string,
  ): Promise<{ client: any; release: (destroy?: boolean) => void }> => {
    let entry = await getPool(database)
    let client: any
    try {
      client = await entry.pool.connect()
    } catch (error) {
      if (endpoint.sslMode !== 'prefer' || !entry.tls || !isTlsUnsupportedError(error)) {
        throw wrapDriverError(error)
      }
      // 只回落一次：该库后续重建池直接走明文。
      plainFallback.add(database)
      void retireEntry(database, entry)
      entry = await getPool(database)
      try {
        client = await entry.pool.connect()
      } catch (retryError) {
        throw wrapDriverError(retryError)
      }
    }
    entry.active += 1
    let released = false
    return {
      client,
      release: (destroy = false): void => {
        if (released) return
        released = true
        try {
          if (destroy) client.release(true)
          else client.release()
        } catch {
          // 已销毁的连接再释放会抛错，忽略。
        }
        releaseEntry(entry)
      },
    }
  }

  /**
   * 执行一条元数据查询，按对象行返回（SQL 别名即字段名）。
   * @param database 目标库名。
   * @param text 带 `$1…` 占位符的 SQL。
   * @param values 占位符参数。
   * @param signal 中止信号；中止时销毁连接。
   * @returns 对象行数组。
   */
  const queryRows = async (
    database: string,
    text: string,
    values: unknown[] = [],
    signal?: AbortSignal,
  ): Promise<Record<string, unknown>[]> => {
    if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
    const lease = await connectClient(database)
    const client = lease.client
    const onAbort = (): void => {
      lease.release(true)
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
      const result = await client.query({ text, values })
      return Array.isArray(result?.rows) ? (result.rows as Record<string, unknown>[]) : []
    } catch (error) {
      if (isAborted(signal)) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      lease.release()
    }
  }

  /**
   * 执行一条读语句：游标流式读到 `maxRows + 1` 行，超出的部分不再取。
   * @param client 已借出的连接。
   * @param statement 语句与参数。
   * @param index 语句序号。
   * @param maxRows 返回行数上限。
   * @param started 起始时间戳（毫秒）。
   * @returns 语句结果（含列、行与行数）。
   */
  const runReadStatement = async (
    client: any,
    statement: { sql: string; params?: unknown[] },
    index: number,
    maxRows: number,
    started: number,
  ): Promise<StatementResult> => {
    const Cursor = await loadCursor()
    const limit = Math.max(0, Math.trunc(maxRows)) + 1
    const cursor = client.query(
      new Cursor(statement.sql, statement.params ?? [], { rowMode: 'array' }),
    ) as PgCursorLike
    const rows: unknown[][] = []
    let columns: ColumnMeta[] = []
    let exhausted = false
    try {
      while (!exhausted && rows.length < limit) {
        const want = Math.min(limit - rows.length, CURSOR_BATCH_ROWS)
        const batch = await cursor.read(want)
        // 行描述在第一批数据之前到达，即使 0 行也能拿到列。
        if (columns.length === 0) columns = columnsFromPgFields(cursor._result?.fields)
        if (!Array.isArray(batch) || batch.length === 0) {
          exhausted = true
          break
        }
        for (const row of batch) {
          if (rows.length >= limit) break
          rows.push(row)
        }
      }
    } finally {
      // 只在正常读完 / 读满上限后关闭：读失败时连接可能已销毁或游标已进入 error
      // 状态，此时 close() 可能等不到 readyForQuery 而挂住。
      if (exhausted || rows.length === limit) {
        try {
          await cursor.close()
        } catch {
          // 关闭失败不掩盖原异常。
        }
      }
    }
    const result = buildResult(rows, columns, { maxRows, durationMs: now() - started })
    return {
      index,
      ok: true,
      columns: result.columns,
      rows: result.rows,
      rowCount: result.rowCount,
      truncated: result.truncated,
      ...(result.hasMore === true ? { hasMore: true } : {}),
      durationMs: result.durationMs,
    }
  }

  /**
   * 执行一条写语句：只回报影响行数，不返回列。
   * @param client 已借出的连接。
   * @param statement 语句与参数。
   * @param index 语句序号。
   * @param started 起始时间戳（毫秒）。
   * @returns 语句结果（含 affectedRows）。
   */
  const runWriteStatement = async (
    client: any,
    statement: { sql: string; params?: unknown[] },
    index: number,
    started: number,
  ): Promise<StatementResult> => {
    const result = await client.query({ text: statement.sql, values: statement.params ?? [] })
    const affectedRows = typeof result?.rowCount === 'number' ? result.rowCount : 0
    return {
      index,
      ok: true,
      affectedRows,
      durationMs: Math.max(0, Math.round(now() - started)),
    }
  }

  /**
   * 依次执行语句：事务模式失败回滚、成功提交；结束时复位 `statement_timeout`。
   * @param options 语句、事务 / 中止 / 行数 / 超时选项。
   * @returns 每条语句的结果。
   */
  const runStatements = async (options: RunStatementsOptions): Promise<StatementResult[]> => {
    const database = databaseOf(options.database)
    const lease = await connectClient(database)
    const client = lease.client
    const results: StatementResult[] = []
    let failed = false
    let transactionOpen = false
    let timeoutSet = false
    const onAbort = (): void => {
      // 直接销毁连接，让正在等待的查询立即失败。
      lease.release(true)
    }
    options.signal?.addEventListener('abort', onAbort, { once: true })
    try {
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      if (options.useTransaction || options.readOnly === true) {
        await client.query(options.readOnly === true ? 'BEGIN READ ONLY' : 'BEGIN')
        transactionOpen = true
      }
      for (let index = 0; index < options.statements.length; index += 1) {
        if (isAborted(options.signal)) {
          failed = true
          break
        }
        const statement = options.statements[index]
        const started = now()
        try {
          // statement_timeout 只接受整数毫秒：这里直接拼数字，避免参数化后类型不确定。
          const timeoutMs = Math.max(0, Math.trunc(options.timeoutMs))
          await client.query(`SET statement_timeout = ${timeoutMs}`)
          timeoutSet = true
          if (isReadStatement(statement.sql)) {
            results.push(await runReadStatement(client, statement, index, options.maxRows, started))
          } else {
            results.push(await runWriteStatement(client, statement, index, started))
          }
        } catch (error) {
          if (isAborted(options.signal)) {
            failed = true
            throw new DbError('CANCELLED', '操作已取消')
          }
          // 缺驱动不是语句错误：直接上抛，避免把「先安装依赖」伪装成 SQL 失败。
          if (error instanceof DbError && error.code === 'DRIVER_UNAVAILABLE') {
            failed = true
            throw error
          }
          const wrapped = wrapDriverError(error)
          results.push({
            index,
            ok: false,
            error: { code: wrapped.code, message: wrapped.message },
            durationMs: Math.max(0, Math.round(now() - started)),
          })
          // 有语句失败：事务模式下必须回滚，否则会把半截改动提交出去。
          failed = true
          if (options.stopOnError) {
            break
          }
        }
      }
      if (transactionOpen) {
        await client.query(failed ? 'ROLLBACK' : 'COMMIT')
        transactionOpen = false
      }
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      return results
    } catch (error) {
      if (transactionOpen) {
        try {
          await client.query('ROLLBACK')
        } catch {
          // 连接已销毁时回滚失败，忽略。
        }
        transactionOpen = false
      }
      if (isAborted(options.signal)) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      if (timeoutSet) {
        try {
          // 连接回到池里之前恢复默认：0 表示不限时。
          await client.query('SET statement_timeout = 0')
        } catch {
          // 连接已销毁或事务已结束时复位失败，忽略。
        }
      }
      options.signal?.removeEventListener('abort', onAbort)
      lease.release()
    }
  }

  return {
    type: 'postgres',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const database = databaseOf()
      const started = now()
      const rows = await queryRows(database, 'SELECT version() AS version', [], signal)
      return {
        serverVersion: String(rows[0]?.version ?? ''),
        latencyMs: Math.max(0, Math.round(now() - started)),
        database,
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      const rows = await queryRows(
        databaseOf(),
        'SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname',
      )
      return rows
        .map(row => String(row.datname ?? ''))
        .filter(name => name !== '')
        .map(name => ({ name }))
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      // `_` 在 LIKE 里是通配符，用默认转义符 `\` 转义（标准字符串里写作 `\\_`）。
      const rows = await queryRows(
        databaseOf(database),
        "SELECT nspname FROM pg_namespace"
        + " WHERE nspname NOT LIKE 'pg\\_%' AND nspname <> 'information_schema'"
        + ' ORDER BY nspname',
      )
      return rows
        .map(row => String(row.nspname ?? ''))
        .filter(name => name !== '')
        .map(name => ({ name }))
    },

    async listTables(options: ListTablesOptions): Promise<TableInfo[]> {
      const database = databaseOf(options.database)
      const schema = options.schema ?? endpoint.schema ?? 'public'
      const params: unknown[] = [database, schema]
      let like = ''
      if (typeof options.like === 'string' && options.like.trim() !== '') {
        like = ' AND table_name LIKE $3'
        params.push(options.like.trim())
      }
      const rows = await queryRows(
        database,
        'SELECT table_name, table_type FROM information_schema.tables'
        + ` WHERE table_catalog = $1 AND table_schema = $2${like}`
        + ' ORDER BY table_name',
        params,
      )
      return rows.map(row => ({
        name: String(row.table_name ?? ''),
        kind: String(row.table_type ?? '').toUpperCase().includes('VIEW') ? 'view' as const : 'table' as const,
        schema,
        database,
      }))
    },

    async describe(options: DescribeOptions): Promise<TableDescription> {
      const database = databaseOf(options.database)
      const schema = options.schema ?? endpoint.schema ?? 'public'
      const columns = await queryRows(database, COLUMNS_SQL, [schema, options.table])
      const indexes = await queryRows(database, INDEXES_SQL, [schema, options.table])
      const foreignKeys = await queryRows(database, FOREIGN_KEYS_SQL, [schema, options.table])
      const tableRow = (await queryRows(database, TABLE_TYPE_SQL, [schema, options.table]))[0]
      return {
        columns: columnInfosOf(columns),
        indexes: indexInfosOf(indexes),
        foreignKeys: foreignKeyInfosOf(foreignKeys),
        options: { tableType: tableRow?.tableType ?? null },
      }
    },

    runStatements,

    async close(): Promise<void> {
      closed = true
      const entries = [...pools.entries()]
      await Promise.all(entries.map(([database, entry]) => retireEntry(database, entry)))
    },
  }
}
