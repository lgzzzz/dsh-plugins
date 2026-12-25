/**
 * 给模型用的 19 个工具：`db_connection_*`（8 个）、结构浏览（4 个）、查询 / 写入（4 个）、
 * Redis（3 个）与历史（1 个）。
 *
 * 全部是普通对象（不用 `defineTool`，避免任何 `@deepseek-ai/*` 值导入）：
 *   - `parameters` 是手写 JSON Schema；
 *   - `output.schema` 宽松为 object，业务失败也返回对象；
 *   - 写工具依赖连接级「允许写操作」；危险语句 / 命令由 `tools/pre-execute` 审批。
 */

import { LIMITS } from '../protocol.ts'
import { CONNECTION_COLORS, CONNECTION_TYPE_KEYS, SSL_MODES } from './types.ts'
import type { ConnectionsService } from './connections.ts'
import type { DataService } from './data.ts'
import type { HistoryStore } from './history.ts'
import { failureOf } from './errors.ts'
import {
  DATABASE_MAX,
  HOST_MAX,
  NAME_MAX,
  NOTES_MAX,
  PASSWORD_MAX,
  SCHEMA_MAX,
  URL_MAX,
  USERNAME_MAX,
} from './model.ts'

/** 工具执行上下文（DSH 传完整对象；这里只取取消信号，第二参数可省略）。 */
export interface ToolExecContext {
  signal?: AbortSignal
}

/** 工具定义（与宿主 tools 服务兼容的最小子集）。 */
export interface ToolDefinition {
  name: string
  description: string
  parameters: Record<string, unknown>
  output: {
    schema: Record<string, unknown>
    render: (args: unknown, value: unknown) => { type: 'text'; text: string }[]
  }
  isConcurrencySafe: () => boolean
  execute: (args: unknown, exec?: ToolExecContext) => Promise<unknown>
}

/** 所有工具共用的输出声明。 */
const OUTPUT = {
  schema: { type: 'object' },
  render(_args: unknown, value: unknown) {
    return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }]
  },
}

/** 连接 id 参数描述。 */
const ID_DESCRIPTION = '连接 id（由 db_connection_list 返回）。'

/** 连接业务字段的 JSON Schema。 */
function profileProperties(update = false): Record<string, unknown> {
  return {
    name: { type: 'string', minLength: 1, maxLength: NAME_MAX, description: '连接名，1–80 个字符；名称不区分大小写且不能与已有连接重名。' },
    type: { type: 'string', enum: [...CONNECTION_TYPE_KEYS], description: '连接类型：mysql / postgres / sqlite / mongodb / redis。' },
    host: { type: 'string', maxLength: HOST_MAX, description: '主机名或 IP；SQLite 为数据库文件绝对路径。与 url 至少填一个。' },
    port: { type: 'integer', minimum: 1, maximum: 65535, description: '端口 1–65535；省略用类型默认端口（3306 / 5432 / 27017 / 6379）。SQLite 不使用。' },
    username: { type: 'string', maxLength: USERNAME_MAX, description: '用户名；Redis 为 ACL 用户名。SQLite 不使用。' },
    password: {
      type: 'string',
      maxLength: PASSWORD_MAX,
      description: update
        ? '密码；省略表示不修改，传空字符串表示清除。任何返回都不会包含它。'
        : '密码，只写入，任何返回都不会包含它。',
    },
    database: { type: 'string', maxLength: DATABASE_MAX, description: 'MySQL / PostgreSQL 默认库；MongoDB 认证库；Redis 库编号 0–15。SQLite 不使用。' },
    schema: { type: 'string', maxLength: SCHEMA_MAX, description: '仅 PostgreSQL：schema 名，默认 public。' },
    sslMode: { type: 'string', enum: [...SSL_MODES], description: 'TLS 校验方式，默认 prefer。SQLite 不使用。' },
    url: { type: 'string', maxLength: URL_MAX, description: '连接 URL（优先于 host / port）：mysql://、postgres://、mongodb://、redis:// / rediss://。SQLite 不使用。' },
    notes: { type: 'string', maxLength: NOTES_MAX, description: '备注，最多 2000 个字符。' },
    allowWrites: { type: 'boolean', description: '是否允许写操作，默认 false。写工具与危险语句都要求它为 true；新建时传 true 或把已有连接从 false 改成 true 会要求用户批准。' },
    color: { type: 'string', enum: [...CONNECTION_COLORS], description: '连接颜色标记，默认 default。' },
  }
}

/** 读参数里的字符串。 */
function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  return typeof value === 'string' ? value : undefined
}

/** 参数对象。 */
function objectOf(args: unknown): Record<string, unknown> {
  return typeof args === 'object' && args !== null && !Array.isArray(args)
    ? args as Record<string, unknown>
    : {}
}

/** 把执行取消信号附加到数据层输入；接口未声明 signal 的路径运行时忽略该字段。 */
function withSignal<T extends object>(input: T, exec: ToolExecContext | undefined): T & { signal?: AbortSignal } {
  const signal = exec?.signal
  return signal === undefined ? input : { ...input, signal }
}

/** 夹取整数参数；省略 / 非数字时返回 undefined，交给数据层用默认值。 */
function clampToolInteger(value: unknown, min: number, max: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.max(min, Math.min(Math.floor(value), max))
}

/** 连接类型工具。 */
function typesTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_types',
    description: '列出支持的连接类型（MySQL / PostgreSQL / SQLite / MongoDB / Redis）：默认端口、URL scheme、字段能力与可用操作。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 256, description: '可选过滤串，匹配类型 key 或显示名；省略表示全部。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: args => connections.types({ query: text(objectOf(args), 'query') }),
  }
}

/** 列表工具。 */
function listTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_list',
    description: '列出已保存的连接（脱敏视图，按更新时间倒序）。密码永不回显，只给 hasPassword；URL 的 userinfo 显示为 ***:***。可按关键词与类型过滤。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 256, description: '模糊匹配名称、主机、数据库、备注；省略表示不过滤。' },
        type: { type: 'string', enum: [...CONNECTION_TYPE_KEYS], description: '只看某一种类型；省略表示全部。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: args => connections.list({ query: text(objectOf(args), 'query'), type: text(objectOf(args), 'type') }),
  }
}

/** 单条详情工具。 */
function getTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_get',
    description: '取单条连接的脱敏详情：密码只给 hasPassword，URL userinfo 已脱敏。找不到时返回 NOT_FOUND。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION } },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: args => connections.get(objectOf(args).id),
  }
}

/** 新建工具。 */
function createTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_create',
    description: '新建一条数据库连接配置。密码只写入、永不回显；host 与 url 至少填一个（URL 优先）；名称不区分大小写且唯一。新建时把「允许写操作」设为 true 会经审批（tools/pre-execute）请求用户批准。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'type'],
      properties: profileProperties(),
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: args => connections.create(objectOf(args)),
  }
}

/** 修改工具。 */
function updateTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_update',
    description: '修改一条连接：只改显式给出的字段，省略的字段保持不变；password 传空字符串表示清除。把「允许写操作」从关闭改为开启会经审批（tools/pre-execute）请求用户批准。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION }, ...profileProperties(true) },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: args => {
      const { id, ...patch } = objectOf(args)
      return connections.update(id, patch)
    },
  }
}

/** 复制工具。 */
function duplicateTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_duplicate',
    description: '复制一条连接（含密码，密码永不回显）。默认新名为「原名 副本」，重名自动追加 2/3 …。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: '源连接 id。' },
        newName: { type: 'string', minLength: 1, maxLength: NAME_MAX, description: '可选的新名称；省略时用「原名 副本」。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: args => connections.duplicate(objectOf(args).id, objectOf(args).newName),
  }
}

/** 删除工具。 */
function deleteTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_delete',
    description: '删除一条连接配置；confirmName 必须与当前连接名完全一致。删除前会经审批（tools/pre-execute）请求用户批准；只删除本机保存的配置，不操作数据库。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'confirmName'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        confirmName: { type: 'string', minLength: 1, maxLength: NAME_MAX, description: '当前连接名，必须完全一致。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: args => connections.remove(objectOf(args).id, objectOf(args).confirmName),
  }
}

/** 连接测试工具。 */
function testTool(connections: ConnectionsService): ToolDefinition {
  return {
    name: 'db_connection_test',
    description: '测试连接：建立一次连接并返回服务器版本与延迟。只读（会产生一次网络连接）。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION } },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: args => connections.test({ id: objectOf(args).id }),
  }
}

/** 库列表工具。 */
function listDatabasesTool(data: DataService): ToolDefinition {
  return {
    name: 'db_list_databases',
    description: '列出连接可访问的数据库（Redis 返回 0–15 库编号）。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: { id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION } },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => data.listDatabases({ connectionId: objectOf(args).id, signal: exec?.signal }),
  }
}

/** 表列表工具。 */
function listTablesTool(data: DataService): ToolDefinition {
  return {
    name: 'db_list_tables',
    description: '列出库中的表 / 视图 / 集合（Redis 不支持）。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        schema: { type: 'string', maxLength: 256, description: '仅 PostgreSQL：schema 名。' },
        like: { type: 'string', maxLength: 256, description: '可选名称过滤（SQL LIKE 语义）。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.listTables({
        connectionId: input.id,
        database: input.database,
        schema: input.schema,
        like: input.like,
        signal: exec?.signal,
      })
    },
  }
}

/** 结构工具。 */
function describeTool(data: DataService): ToolDefinition {
  return {
    name: 'db_describe_table',
    description: '返回表 / 集合的结构：字段、索引、外键（MongoDB 返回集合选项与索引）。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'table'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        schema: { type: 'string', maxLength: 256, description: '仅 PostgreSQL：schema 名。' },
        table: { type: 'string', minLength: 1, maxLength: 256, description: '表名 / 集合名。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.describe({
        connectionId: input.id,
        database: input.database,
        schema: input.schema,
        table: input.table,
        signal: exec?.signal,
      })
    },
  }
}

/** schema 摘要工具。 */
function schemaContextTool(data: DataService): ToolDefinition {
  return {
    name: 'db_schema_context',
    description: '生成紧凑的 schema 摘要（表名 + 字段名与类型），适合放进提示词。只读，最多 30 张表、每表 40 列。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        schema: { type: 'string', maxLength: 256, description: '仅 PostgreSQL：schema 名。' },
        tables: { type: 'array', items: { type: 'string', maxLength: 256 }, description: '可选：只摘要这些表。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = objectOf(args)
      try {
        const listed = await data.listTables({
          connectionId: input.id,
          database: input.database,
          schema: input.schema,
          signal: exec?.signal,
        })
        if (listed.ok !== true) return listed
        const wanted = Array.isArray(input.tables) ? new Set(input.tables.filter(item => typeof item === 'string')) : undefined
        const tables = listed.tables.filter(table => wanted === undefined || wanted.has(table.name)).slice(0, 30)
        const lines: string[] = []
        for (const table of tables) {
          const described = await data.describe({
            connectionId: input.id,
            database: input.database,
            schema: input.schema,
            table: table.name,
            signal: exec?.signal,
          })
          if (described.ok !== true) {
            lines.push(`${table.name}（结构读取失败）`)
            continue
          }
          const description = described.description as {
            columns?: { name: string; dataType: string; nullable?: boolean; key?: string | null }[]
          }
          const columns = (description.columns ?? []).slice(0, 40).map(column => (
            `${column.name} ${column.dataType}${column.nullable === false ? ' NOT NULL' : ''}${column.key === 'PK' ? ' PK' : ''}`
          ))
          lines.push(`${table.name}(${columns.join(', ')})`)
        }
        return { ok: true, context: lines.join('\n'), tableCount: tables.length }
      } catch (error) {
        return failureOf(error)
      }
    },
  }
}

/** 只读查询工具。 */
function queryTool(data: DataService): ToolDefinition {
  return {
    name: 'db_query',
    description: '执行只读查询：SQL 连接只允许单条 SELECT / SHOW / DESCRIBE / EXPLAIN / WITH；实际执行的是分类器确认过的那一条语句文本（会去掉首尾空白与结尾分号）；语句失败时返回 ok:false。MongoDB 传 operation（find / aggregate / count / distinct）。默认返回 100 行，最多 1000 行。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        schema: { type: 'string', maxLength: 256, description: '仅 PostgreSQL：schema 名。' },
        sql: { type: 'string', minLength: 1, maxLength: 1000000, description: '单条只读 SQL（SQL 连接必填）。' },
        operation: { type: 'object', description: 'MongoDB 读操作：{ op, collection, filter?, projection?, sort?, skip?, limit?, pipeline?, field? }。' },
        maxRows: { type: 'integer', minimum: 1, maximum: LIMITS.toolMaxRows, description: '返回行数上限，1–1000，默认 100。' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: LIMITS.maxTimeoutMs, description: '超时毫秒，1000–300000，默认 30000。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.query({
        connectionId: input.id,
        database: input.database,
        schema: input.schema,
        sql: input.sql,
        operation: input.operation,
        // 工具路径统一夹到 1000 行；界面路径仍由数据层允许到 5000。
        maxRows: clampToolInteger(input.maxRows, 1, LIMITS.toolMaxRows),
        timeoutMs: clampToolInteger(input.timeoutMs, 1000, LIMITS.maxTimeoutMs),
        signal: exec?.signal,
      })
    },
  }
}

/** 写 SQL 工具。 */
function executeTool(data: DataService): ToolDefinition {
  return {
    name: 'db_execute',
    description: '执行一条写 SQL（INSERT / UPDATE / DELETE 或 DDL）；只允许单条语句，多条会被拒绝。需要连接开启「允许写操作」；危险语句（DDL、权限、事务控制等）会要求用户批准。默认包在一个事务里。语句执行失败时返回 ok:false（不是 ok:true），并带 failedCount / rolledBack / irreversible 与逐条 results；MySQL 上 DDL、SET autocommit、BEGIN / START TRANSACTION、CALL 会隐式提交或改变事务边界，此时 irreversible 为 true，表示回滚不可靠。单次执行累计影响行数上限为 500（MySQL / PostgreSQL / SQLite 同一口径，含本次调用里的全部语句）：超限返回 MULTI_ROW_AFFECTED(409)，事务内已回滚，库内不留下本次变更；useTransaction:false 无法事后回滚，写语句改为执行前按 500 行估算，估算不出（CALL、多表 UPDATE、INSERT … SELECT 等）或 SQLite 上不开事务执行写语句时直接拒绝，不会先执行再报错。该错误码有两种语义，按 hint 处置：影响行数超过上限（缩小 WHERE 或拆分执行）与主键定位不唯一命中多行（修正 key），不要一律当成主键问题。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'sql'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        schema: { type: 'string', maxLength: 256, description: '仅 PostgreSQL：schema 名。' },
        sql: { type: 'string', minLength: 1, maxLength: 1000000, description: '一条 SQL；默认包在一个事务里。只允许单条语句。' },
        useTransaction: { type: 'boolean', description: '是否用事务包住全部语句，默认 true。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.execute({
        connectionId: input.id,
        database: input.database,
        schema: input.schema,
        sql: input.sql,
        useTransaction: input.useTransaction ?? true,
        stopOnError: true,
        approved: true,
        signal: exec?.signal,
      })
    },
  }
}

/** MongoDB 写工具。 */
function mongoWriteTool(data: DataService): ToolDefinition {
  return {
    name: 'db_mongo_write',
    description: 'MongoDB 文档写入：insertOne / insertMany / updateOne / updateMany / replaceOne / deleteOne / deleteMany。需要连接开启「允许写操作」；updateOne / updateMany / replaceOne / deleteOne / deleteMany（含单文档写）会经审批（tools/pre-execute）请求用户批准，insertOne / insertMany 只需写开关。写操作。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'operation'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 256, description: '库名；省略用连接默认库。' },
        operation: { type: 'object', description: '写操作：{ op, collection, document?, documents?, filter?, update?, upsert? }。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.mongoWrite({
        connectionId: input.id,
        database: input.database,
        operation: input.operation,
        approved: true,
        signal: exec?.signal,
      })
    },
  }
}

/** Redis 扫描工具。 */
function redisScanTool(data: DataService): ToolDefinition {
  return {
    name: 'db_redis_scan',
    description: '按模式扫描 Redis 键（SCAN，不是 KEYS）：返回键名、类型与 TTL；单次最多 500 个键，用 cursor 继续。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 32, description: 'Redis 库编号 0–15；省略用连接默认值。' },
        pattern: { type: 'string', maxLength: 512, description: '匹配模式，默认 *。' },
        cursor: { type: 'string', maxLength: 32, description: 'SCAN 游标，默认 0。' },
        count: { type: 'integer', minimum: 1, maximum: LIMITS.redisScanMaxKeys, description: '单次扫描提示数量，1–500，默认 100。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.redisScan(withSignal({
        connectionId: input.id,
        database: input.database,
        pattern: input.pattern,
        cursor: input.cursor,
        count: clampToolInteger(input.count, 1, LIMITS.redisScanMaxKeys),
      }, exec))
    },
  }
}

/** Redis 读取工具。 */
function redisGetTool(data: DataService): ToolDefinition {
  return {
    name: 'db_redis_get',
    description: '读取单个 Redis 键：类型、TTL、长度与按类型的值（string / hash / list / set / zset / stream，单次最多 200 项）。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'key'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 32, description: 'Redis 库编号 0–15；省略用连接默认值。' },
        key: { type: 'string', minLength: 1, maxLength: 1024, description: '键名。' },
        cursor: { type: 'string', maxLength: 32, description: 'hash / set 的 SCAN 游标（可选）。' },
        count: { type: 'integer', minimum: 1, maximum: LIMITS.redisValueMaxItems, description: '单次返回项数，1–200，默认 200。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.redisGet(withSignal({
        connectionId: input.id,
        database: input.database,
        key: input.key,
        cursor: input.cursor,
        count: clampToolInteger(input.count, 1, LIMITS.redisValueMaxItems),
      }, exec))
    },
  }
}

/** Redis 命令工具。 */
function redisCommandTool(data: DataService): ToolDefinition {
  return {
    name: 'db_redis_command',
    description: '执行一条 Redis 命令（如 GET / HGETALL / SCAN / INFO）。只读命令直接执行；写命令需要连接开启「允许写操作」；FLUSHALL / CONFIG / EVAL 等高危命令会要求用户批准。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'command'],
      properties: {
        id: { type: 'string', minLength: 1, maxLength: 64, description: ID_DESCRIPTION },
        database: { type: 'string', maxLength: 32, description: 'Redis 库编号 0–15；省略用连接默认值。' },
        command: { type: 'string', minLength: 1, maxLength: 10000, description: '命令与参数，例如 `HGETALL user:1`。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => false,
    execute: (args, exec) => {
      const input = objectOf(args)
      return data.redisCommand({
        connectionId: input.id,
        database: input.database,
        command: input.command,
        approved: true,
        signal: exec?.signal,
      })
    },
  }
}

/** 历史工具。 */
function historyTool(history: HistoryStore): ToolDefinition {
  return {
    name: 'db_query_history',
    description: '读取最近的查询历史（连接、库、耗时、行数、成功 / 失败）。只读。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', maxLength: 64, description: '只看某个连接；省略表示全部。' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: '返回条数，1–200，默认 50。' },
      },
    },
    output: OUTPUT,
    isConcurrencySafe: () => true,
    execute(args) {
      const input = objectOf(args)
      const limit = clampToolInteger(input.limit, 1, 200) ?? 50
      return Promise.resolve({
        ok: true,
        entries: history.list({
          ...(typeof input.id === 'string' && input.id !== '' ? { connectionId: input.id } : {}),
          limit,
        }),
      })
    },
  }
}

/** 工具依赖。 */
export interface ToolDependencies {
  connections: ConnectionsService
  data: DataService
  history: HistoryStore
}

/** 全部工具定义。 */
export function createToolDefinitions(deps: ToolDependencies): ToolDefinition[] {
  return [
    typesTool(deps.connections),
    listTool(deps.connections),
    getTool(deps.connections),
    createTool(deps.connections),
    updateTool(deps.connections),
    duplicateTool(deps.connections),
    deleteTool(deps.connections),
    testTool(deps.connections),
    listDatabasesTool(deps.data),
    listTablesTool(deps.data),
    describeTool(deps.data),
    schemaContextTool(deps.data),
    queryTool(deps.data),
    executeTool(deps.data),
    mongoWriteTool(deps.data),
    redisScanTool(deps.data),
    redisGetTool(deps.data),
    redisCommandTool(deps.data),
    historyTool(deps.history),
  ]
}

/** 注册全部工具；返回注销函数。 */
export function registerTools(
  ctx: { tools: { register: (definition: ToolDefinition) => () => void } },
  deps: ToolDependencies,
): () => void {
  const disposers = createToolDefinitions(deps).map(definition => ctx.tools.register(definition))
  return () => {
    for (const dispose of disposers.reverse()) dispose()
  }
}
