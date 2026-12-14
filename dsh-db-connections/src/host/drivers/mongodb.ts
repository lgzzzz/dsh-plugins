/**
 * MongoDB 适配器（官方 mongodb 驱动）。
 *
 * - 驱动模块与连接都懒加载：第一次操作时才 import 驱动并 `connect()`；
 * - 文档统一经 EJSON（`relaxed:false`）序列化，ObjectId / Date / Decimal128
 *   等 BSON 类型都能安全地放进 JSON 响应；
 * - 游标只多取一行判断 `hasMore`，到上限立即关闭，不把整个集合读进内存。
 */

import type {
  ColumnInfo,
  ColumnMeta,
  ConnectionRecord,
  DatabaseInfo,
  IndexInfo,
  ResultSet,
  SchemaInfo,
  StatementResult,
  TableDescription,
  TableInfo,
  TestResult,
} from '../../protocol.ts'
import { DbError } from '../errors.ts'
import { CONNECT_TIMEOUT_MS } from '../limits.ts'
import { buildResult } from '../serialize.ts'
import { addIpv6Brackets, resolveNetworkEndpoint } from './endpoint.ts'
import { wrapDriverError } from './errors.ts'
import { createLikeMatcher } from './like.ts'
import { isTlsUnsupportedError } from './ssl.ts'
import type {
  DescribeOptions,
  DriverAdapter,
  DriverDeps,
  ListTablesOptions,
  MongoOps,
  MongoReadOptions,
  MongoWriteOptions,
  RunStatementsOptions,
} from './types.ts'

/** MongoDB 默认端口。 */
const DEFAULT_PORT = 27017

/** 单次 `insertMany` 最多写入的文档数。 */
const MAX_INSERT_DOCUMENTS = 1000

/** 元数据查询（listCollections / listIndexes / count）的命令级超时（毫秒）。 */
const METADATA_TIMEOUT_MS = 15000

/** 已连接句柄：客户端与 EJSON 实现。 */
interface MongoHandle {
  client: any
  ejson: any
}

/** 写操作影响计数。 */
interface WriteSummary {
  matched: number
  modified: number
  inserted: number
  deleted: number
}

/** 是否为普通对象。 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 已中止时抛 `CANCELLED`。 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
}

/** 读一个计数；驱动缺字段时用回落值。 */
function numberOf(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

/** 把 update / replace 的结果收口成统一计数（upsert 计入 inserted）。 */
function summaryOfUpdate(result: any): WriteSummary {
  return {
    matched: numberOf(result?.matchedCount),
    modified: numberOf(result?.modifiedCount),
    inserted: numberOf(result?.upsertedCount),
    deleted: 0,
  }
}

/** 端口为空时回落到默认端口。 */
function portOf(port: number): number {
  return Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT
}

/** 元数据查询的超时选项：`maxTimeMS` 限制服务端执行，`signal` 兜底网络挂起。 */
function metadataOptions(): { maxTimeMS: number; signal: AbortSignal } {
  return { maxTimeMS: METADATA_TIMEOUT_MS, signal: AbortSignal.timeout(METADATA_TIMEOUT_MS) }
}

/**
 * 由连接记录拼出 MongoDB URI（不带 TLS 参数，TLS 由 {@link applyMongoTls} 追加）：
 * 显式 URL 原样使用，否则按 host / port / 认证库拼 `mongodb://` 串。
 */
function buildMongoUri(record: ConnectionRecord): string {
  const endpoint = resolveNetworkEndpoint(record)
  if (endpoint.host === '') {
    throw new DbError('INVALID_INPUT', '请填写主机名，或直接填写 MongoDB 连接串', { field: 'host' })
  }
  const userinfo = endpoint.username === undefined || endpoint.username === ''
    ? ''
    : `${encodeURIComponent(endpoint.username)}`
      + `${endpoint.password === undefined ? '' : `:${encodeURIComponent(endpoint.password)}`}@`
  const query: string[] = []
  const authSource = endpoint.authSource ?? endpoint.database
  if (authSource !== undefined && authSource !== '') {
    query.push(`authSource=${encodeURIComponent(authSource)}`)
  }
  const suffix = query.length === 0 ? '' : `/?${query.join('&')}`
  // IPv6 字面量在 URI 里必须带方括号。
  return `mongodb://${userinfo}${addIpv6Brackets(endpoint.host)}:${portOf(endpoint.port)}${suffix}`
}

/**
 * 在 URI 上覆盖 TLS 参数（保留其余 query）：delete 后再 set，保证显式 sslMode 生效。
 * `attempt` 为 `tls` 走加密、`plain` 走明文；返回新的连接串。
 */
function applyMongoTls(uri: string, attempt: 'tls' | 'plain', sslMode: string): string {
  const hashIndex = uri.indexOf('#')
  const hash = hashIndex === -1 ? '' : uri.slice(hashIndex)
  const withoutHash = hashIndex === -1 ? uri : uri.slice(0, hashIndex)
  const queryIndex = withoutHash.indexOf('?')
  const base = queryIndex === -1 ? withoutHash : withoutHash.slice(0, queryIndex)
  const params = new URLSearchParams(queryIndex === -1 ? '' : withoutHash.slice(queryIndex + 1))
  params.delete('tls')
  params.delete('ssl')
  params.delete('tlsAllowInvalidCertificates')
  if (attempt === 'plain') {
    params.set('tls', 'false')
  } else if (sslMode === 'verify-full') {
    params.set('tls', 'true')
    params.set('tlsAllowInvalidCertificates', 'false')
  } else {
    // prefer / require：加密但不校验证书；prefer 的「不支持 TLS 回落」由连接逻辑处理。
    params.set('tls', 'true')
    params.set('tlsAllowInvalidCertificates', 'true')
  }
  const query = params.toString()
  return `${base}${query === '' ? '' : `?${query}`}${hash}`
}

/** 生成按优先级尝试的连接串：prefer 先 TLS、服务器不支持时再明文，其余模式只试一次。 */
function mongoUriAttempts(record: ConnectionRecord): Array<{ uri: string; tls: boolean }> {
  const endpoint = resolveNetworkEndpoint(record)
  const base = typeof record.url === 'string' && record.url !== '' ? record.url : buildMongoUri(record)
  switch (endpoint.sslMode) {
    case 'disable':
      return [{ uri: applyMongoTls(base, 'plain', endpoint.sslMode), tls: false }]
    case 'prefer':
      return [
        { uri: applyMongoTls(base, 'tls', endpoint.sslMode), tls: true },
        { uri: applyMongoTls(base, 'plain', endpoint.sslMode), tls: false },
      ]
    default:
      return [{ uri: applyMongoTls(base, 'tls', endpoint.sslMode), tls: true }]
  }
}

/**
 * 把一批 BSON 文档展开成表格结果：先 EJSON 序列化，再按顶层字段并集转成行列。
 *
 * `_id` 固定放第一列，其余字段按首次出现顺序排列；返回前 `maxRows` 行，
 * 多取的那一行只用于判断 `hasMore`。
 */
function documentsToResult(
  docs: readonly unknown[],
  maxRows: number,
  durationMs: number,
  ejson: any,
): ResultSet {
  const limit = Math.max(0, maxRows)
  const records: Record<string, unknown>[] = []
  for (const doc of docs.slice(0, limit)) {
    const serialized = ejson.serialize(doc, { relaxed: false })
    // 正常 find / aggregate 返回文档；标量结果包一层 `value` 列，避免整行变空。
    records.push(isPlainObject(serialized) ? serialized : { value: serialized })
  }
  const rest: string[] = []
  const seen = new Set<string>()
  for (const record of records) {
    for (const key of Object.keys(record)) {
      if (seen.has(key)) continue
      seen.add(key)
      if (key !== '_id') rest.push(key)
    }
  }
  const fields = seen.has('_id') ? ['_id', ...rest] : rest
  const rows = records.map(record => fields.map(field => record[field] ?? null))
  const columns: ColumnMeta[] = fields.map(name => ({ name, dataType: '' }))
  return buildResult(rows, columns, {
    maxRows: limit,
    durationMs,
    ...(docs.length > limit ? { hasMore: true } : {}),
  })
}

/** 创建 MongoDB 适配器。 */
export function createMongoAdapter(record: ConnectionRecord, deps: DriverDeps = {}): DriverAdapter {
  const endpoint = resolveNetworkEndpoint(record)
  const now = deps.now ?? Date.now
  let handlePromise: Promise<MongoHandle> | undefined
  let closed = false

  const loadDriver = async (): Promise<any> => {
    if (deps.loadMongo !== undefined) return await deps.loadMongo()
    return await import('mongodb')
  }

  /** 懒加载驱动并建立连接；失败后清空句柄，允许下次重试。 */
  const getHandle = async (): Promise<MongoHandle> => {
    if (closed) throw new DbError('CONNECTION_FAILED', '连接已关闭')
    if (handlePromise === undefined) {
      handlePromise = (async (): Promise<MongoHandle> => {
        let mongodb: any
        try {
          mongodb = await loadDriver()
        } catch (error) {
          throw new DbError(
            'DRIVER_UNAVAILABLE',
            '缺少 mongodb 驱动：在插件仓库根目录执行 pnpm install 后重试',
            { detail: error instanceof Error ? error.message : String(error) },
          )
        }
        const { MongoClient, EJSON } = mongodb
        // mongodb 7.x 的顶层没有再导出 EJSON，回落到 BSON.EJSON（同一份实现）。
        const ejson = EJSON ?? mongodb.BSON?.EJSON
        if (typeof MongoClient !== 'function' || typeof ejson?.serialize !== 'function') {
          throw new DbError(
            'DRIVER_UNAVAILABLE',
            'mongodb 驱动不可用：在插件仓库根目录执行 pnpm install 后重试',
            { detail: '模块未导出 MongoClient 或 EJSON' },
          )
        }
        const attempts = mongoUriAttempts(record)
        let lastError: unknown
        for (let index = 0; index < attempts.length; index += 1) {
          const attempt = attempts[index]
          let client: any
          try {
            client = new MongoClient(attempt.uri, {
              serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
              connectTimeoutMS: CONNECT_TIMEOUT_MS,
              maxPoolSize: 5,
            })
          } catch (error) {
            throw wrapDriverError(error)
          }
          try {
            await client.connect()
            return { client, ejson }
          } catch (error) {
            try {
              await client.close()
            } catch {
              // 关闭失败不掩盖连接错误。
            }
            lastError = error
            // prefer 只在「服务器不支持 TLS」时回落；认证 / 证书 / 网络错误直接上抛。
            if (index + 1 < attempts.length && isTlsUnsupportedError(error)) continue
            throw wrapDriverError(error)
          }
        }
        throw wrapDriverError(lastError)
      })()
    }
    try {
      return await handlePromise
    } catch (error) {
      handlePromise = undefined
      throw wrapDriverError(error)
    }
  }

  /**
   * 数据操作的目标库：显式传入优先，其次连接串 / 记录里的默认库。
   *
   * 以前最后会回落到 `admin`，于是省略 database 的读写会静默打到 admin 库
   * （连接串写的是 `/app` 时与用户预期完全不同，审计 D-3）。现在没有默认库就直接报错，
   * 让调用方显式选择；只有「列库 / 列表」这类元数据操作仍按 admin 兜底。
   */
  const databaseOf = (database?: string): string => {
    if (typeof database === 'string' && database !== '') return database
    if (endpoint.database !== undefined && endpoint.database !== '') return endpoint.database
    throw new DbError(
      'INVALID_INPUT',
      '没有默认数据库：请显式指定 database，或在连接配置 / 连接串里写库名',
      {
        field: 'database',
        hint: '省略 database 不再默认落到 admin 库；库选择必须明确，避免读写到错误的库。',
      },
    )
  }

  /** 取集合句柄；集合名为空时直接报输入错误，不触发连接。 */
  const resolveCollection = async (
    database: string | undefined,
    collectionName: string,
  ): Promise<{ db: any; collection: any; ejson: any }> => {
    if (typeof collectionName !== 'string' || collectionName.trim() === '') {
      throw new DbError('INVALID_INPUT', '请填写集合名', { field: 'collection' })
    }
    const handle = await getHandle()
    const db = handle.client.db(databaseOf(database))
    return { db, collection: db.collection(collectionName), ejson: handle.ejson }
  }

  /**
   * 执行一次游标操作：注册中止监听，中止时关闭游标；
   * 结束后注销监听并兜底关闭。中止优先映射为 `CANCELLED`。
   */
  const withAbort = async <T>(
    signal: AbortSignal | undefined,
    operation: (setCursor: (cursor: any) => void) => Promise<T>,
  ): Promise<T> => {
    let cursor: any
    let cursorClosed = false
    const closeCursor = async (): Promise<void> => {
      if (cursor === undefined || cursorClosed) return
      cursorClosed = true
      try {
        await cursor.close()
      } catch {
        // 游标已耗尽或已关闭时忽略。
      }
    }
    const onAbort = (): void => {
      void closeCursor()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      throwIfAborted(signal)
      const value = await operation((next: any) => {
        cursor = next
      })
      throwIfAborted(signal)
      return value
    } catch (error) {
      if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    } finally {
      signal?.removeEventListener('abort', onAbort)
      await closeCursor()
    }
  }

  const find = async (options: MongoReadOptions): Promise<ResultSet> => {
    throwIfAborted(options.signal)
    const { collection, ejson } = await resolveCollection(options.database, options.collection)
    const started = now()
    return await withAbort(options.signal, async (setCursor) => {
      const cursor = collection.find(options.filter ?? {}, {
        projection: options.projection,
        sort: options.sort,
        skip: options.skip,
        limit: options.maxRows + 1,
        maxTimeMS: options.timeoutMs,
      })
      setCursor(cursor)
      const docs = await cursor.toArray()
      return documentsToResult(docs, options.maxRows, now() - started, ejson)
    })
  }

  const aggregate = async (options: MongoReadOptions): Promise<ResultSet> => {
    throwIfAborted(options.signal)
    const { collection, ejson } = await resolveCollection(options.database, options.collection)
    const started = now()
    return await withAbort(options.signal, async (setCursor) => {
      const cursor = collection.aggregate(options.pipeline ?? [], { maxTimeMS: options.timeoutMs })
      setCursor(cursor)
      const docs: unknown[] = []
      for await (const doc of cursor) {
        docs.push(doc)
        if (docs.length > options.maxRows) break
      }
      return documentsToResult(docs, options.maxRows, now() - started, ejson)
    })
  }

  const count = async (options: MongoReadOptions): Promise<number> => {
    throwIfAborted(options.signal)
    const { collection } = await resolveCollection(options.database, options.collection)
    try {
      throwIfAborted(options.signal)
      const value = await collection.countDocuments(options.filter ?? {}, { maxTimeMS: options.timeoutMs })
      throwIfAborted(options.signal)
      return numberOf(value)
    } catch (error) {
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    }
  }

  const distinct = async (options: MongoReadOptions): Promise<unknown[]> => {
    throwIfAborted(options.signal)
    if (typeof options.field !== 'string' || options.field.trim() === '') {
      throw new DbError('INVALID_INPUT', '请填写要去重的字段名', { field: 'field' })
    }
    const { collection, ejson } = await resolveCollection(options.database, options.collection)
    try {
      const values = await collection.distinct(
        options.field,
        options.filter ?? {},
        { maxTimeMS: options.timeoutMs },
      )
      throwIfAborted(options.signal)
      const list: unknown[] = Array.isArray(values) ? values : []
      return list.map(value => ejson.serialize(value, { relaxed: false }))
    } catch (error) {
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    }
  }

  const write = async (options: MongoWriteOptions): Promise<WriteSummary> => {
    throwIfAborted(options.signal)
    const { collection, ejson } = await resolveCollection(options.database, options.collection)
    const maxTimeMS = options.timeoutMs
    try {
      throwIfAborted(options.signal)
      const filter = options.filter === undefined ? {} : ejson.deserialize(options.filter)
      switch (options.op) {
        case 'insertOne': {
          if (options.document === undefined) {
            throw new DbError('INVALID_INPUT', '请填写要插入的文档', { field: 'document' })
          }
          const result = await collection.insertOne(ejson.deserialize(options.document), { maxTimeMS })
          return { matched: 0, modified: 0, inserted: numberOf(result?.insertedCount, 1), deleted: 0 }
        }
        case 'insertMany': {
          const documents = options.documents
          if (!Array.isArray(documents) || documents.length === 0) {
            throw new DbError('INVALID_INPUT', '请填写要插入的文档列表', { field: 'documents' })
          }
          if (documents.length > MAX_INSERT_DOCUMENTS) {
            throw new DbError(
              'LIMIT_REACHED',
              `单次最多插入 ${MAX_INSERT_DOCUMENTS} 个文档，请分批写入`,
              { field: 'documents' },
            )
          }
          const result = await collection.insertMany(
            documents.map(document => ejson.deserialize(document)),
            { maxTimeMS },
          )
          return {
            matched: 0,
            modified: 0,
            inserted: numberOf(result?.insertedCount, documents.length),
            deleted: 0,
          }
        }
        case 'updateOne':
        case 'updateMany': {
          if (options.update === undefined) {
            throw new DbError('INVALID_INPUT', '请填写更新内容', { field: 'update' })
          }
          const update = ejson.deserialize(options.update)
          const commandOptions = { maxTimeMS, upsert: options.upsert === true }
          const result = options.op === 'updateOne'
            ? await collection.updateOne(filter, update, commandOptions)
            : await collection.updateMany(filter, update, commandOptions)
          return summaryOfUpdate(result)
        }
        case 'replaceOne': {
          const replacement = options.document ?? options.update
          if (replacement === undefined) {
            throw new DbError('INVALID_INPUT', '请填写替换后的文档', { field: 'document' })
          }
          const result = await collection.replaceOne(
            filter,
            ejson.deserialize(replacement),
            { maxTimeMS, upsert: options.upsert === true },
          )
          return summaryOfUpdate(result)
        }
        case 'deleteOne':
        case 'deleteMany': {
          const result = options.op === 'deleteOne'
            ? await collection.deleteOne(filter, { maxTimeMS })
            : await collection.deleteMany(filter, { maxTimeMS })
          return { matched: 0, modified: 0, inserted: 0, deleted: numberOf(result?.deletedCount) }
        }
        default:
          throw new DbError('INVALID_INPUT', `不支持的写操作：${String(options.op)}`, { field: 'op' })
      }
    } catch (error) {
      if (options.signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
      throw wrapDriverError(error)
    }
  }

  const mongo: MongoOps = { find, aggregate, count, distinct, write }

  return {
    type: 'mongodb',

    async test(signal?: AbortSignal): Promise<TestResult> {
      const started = now()
      throwIfAborted(signal)
      const { client } = await getHandle()
      try {
        const admin = client.db('admin')
        await admin.command({ ping: 1 })
        const info = await admin.command({ buildInfo: 1 })
        throwIfAborted(signal)
        return {
          serverVersion: String(info?.version ?? ''),
          latencyMs: now() - started,
          ...(endpoint.database === undefined ? {} : { database: endpoint.database }),
        }
      } catch (error) {
        if (signal?.aborted === true) throw new DbError('CANCELLED', '操作已取消')
        throw wrapDriverError(error)
      }
    },

    async listDatabases(): Promise<DatabaseInfo[]> {
      const { client } = await getHandle()
      try {
        const result = await client.db().admin().listDatabases({ nameOnly: true })
        const databases: unknown[] = Array.isArray(result?.databases) ? result.databases : []
        return databases
          .map(item => {
            const name = (item as { name?: unknown }).name
            return { name: typeof name === 'string' ? name : '' }
          })
          .filter(item => item.name !== '')
      } catch (error) {
        throw wrapDriverError(error)
      }
    },

    async listSchemas(database?: string): Promise<SchemaInfo[]> {
      return [{ name: database ?? endpoint.database ?? 'admin' }]
    },

    async listTables(options: ListTablesOptions): Promise<TableInfo[]> {
      const database = options.database ?? endpoint.database ?? 'admin'
      const { client } = await getHandle()
      try {
        const infos = await client
          .db(database)
          .listCollections({}, { nameOnly: true, ...metadataOptions() })
          .toArray()
        const items: { name?: unknown }[] = Array.isArray(infos) ? infos : []
        const matches = typeof options.like === 'string' && options.like.trim() !== ''
          ? createLikeMatcher(options.like.trim())
          : undefined
        return items
          .map(item => ({
            name: typeof item.name === 'string' ? item.name : '',
            kind: 'collection' as const,
            database,
          }))
          .filter(item => item.name !== '' && (matches === undefined || matches(item.name)))
      } catch (error) {
        throw wrapDriverError(error)
      }
    },

    async describe(options: DescribeOptions): Promise<TableDescription> {
      const { db, collection } = await resolveCollection(options.database, options.table)
      try {
        const infos = await db.listCollections({ name: options.table }, metadataOptions()).toArray()
        const info: any = Array.isArray(infos) && infos.length > 0 ? infos[0] : undefined
        const collectionOptions: Record<string, unknown> = isPlainObject(info?.options)
          ? { ...info.options }
          : {}
        const readOnly = isPlainObject(info?.info) ? info.info.readOnly : undefined
        if (typeof readOnly === 'boolean') collectionOptions.readOnly = readOnly

        const rawIndexes = await collection.indexes(metadataOptions())
        const indexes: IndexInfo[] = (Array.isArray(rawIndexes) ? rawIndexes : []).map((item: any) => ({
          name: typeof item?.name === 'string' ? item.name : '',
          unique: item?.unique === true,
          primary: item?.name === '_id_',
          columns: isPlainObject(item?.key) ? Object.keys(item.key) : [],
        }))

        // MongoDB 没有固定列结构，用 `_id` 占位，真实字段由文档决定。
        const columns: ColumnInfo[] = [
          { name: '_id', dataType: 'ObjectId', nullable: false, defaultValue: null, key: 'PK', position: 0 },
        ]

        let count: number | undefined
        try {
          const value = await collection.estimatedDocumentCount(metadataOptions())
          if (typeof value === 'number' && Number.isFinite(value)) count = value
        } catch {
          // 统计失败不影响结构展示。
        }

        return {
          columns,
          indexes,
          foreignKeys: [],
          options: collectionOptions,
          ...(count === undefined ? {} : { collection: { count } }),
        }
      } catch (error) {
        throw wrapDriverError(error)
      }
    },

    async runStatements(_options: RunStatementsOptions): Promise<StatementResult[]> {
      throw new DbError('UNSUPPORTED_OPERATION', 'MongoDB 连接不支持 SQL，请使用文档操作', {
        hint: '请改用 MongoDB 的 find / aggregate / count / distinct / write 操作',
      })
    },

    async close(): Promise<void> {
      closed = true
      if (handlePromise === undefined) return
      const pending = handlePromise
      handlePromise = undefined
      try {
        const handle = await pending
        await handle.client.close()
      } catch {
        // 关闭失败不改变插件卸载结果。
      }
    },

    mongo,
  }
}
