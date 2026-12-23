/**
 * 数据服务层修复回归：Mongo 只读白名单、截断标记、只读事务、单语句执行、
 * 分页稳定排序、导入大小写与 stopOnError、定点数精度、CSV 边界与公式注入、错误信封。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createDataService } from '../src/host/data.ts'
import { readMongoOperation } from '../src/host/data-nosql.ts'
import { toResultSet } from '../src/host/data-shared.ts'
import { coerceValue } from '../src/host/values.ts'
import { parseCsv, stringifyCsv } from '../src/host/csv.ts'
import { DbError } from '../src/host/errors.ts'

/** 断言抛出的错误码。 */
function throwsCode(fn, code) {
  assert.throws(fn, error => error instanceof DbError && error.code === code)
}

/** 构造连接记录。 */
function record(id, type, extra = {}) {
  return {
    id,
    name: id,
    type,
    allowWrites: true,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  }
}

/** 构造一套门面 + 假适配器。 */
function harness(records) {
  const adapters = new Map()
  const history = []
  const context = {
    connections: {
      requireRecord(id) {
        const found = records.find(item => item.id === id)
        if (found === undefined) throw new DbError('NOT_FOUND', `找不到连接 ${String(id)}`)
        return found
      },
    },
    pool: {
      async run(connection, task) {
        const adapter = adapters.get(connection.id)
        if (adapter === undefined) throw new Error(`缺少假适配器：${connection.id}`)
        return await task(adapter)
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date('2026-01-01T00:00:00.000Z'),
  }
  return { data: createDataService(context), adapters, history, context }
}

/** 单条语句结果。 */
function statementResult(index, extra = {}) {
  return {
    index,
    ok: true,
    columns: [{ name: 'id', dataType: 'int' }],
    rows: [[index + 1]],
    rowCount: 1,
    durationMs: 1,
    ...extra,
  }
}

/** SQL 假适配器：记录 runStatements 入参与 describe 次数。 */
function sqlAdapter(overrides = {}) {
  const calls = { runStatements: [], describe: 0 }
  return {
    type: 'mysql',
    calls,
    async test() { return { serverVersion: '8.0.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'db' }] },
    async listTables() { return [] },
    async describe() {
      calls.describe += 1
      if (overrides.describeError !== undefined) throw overrides.describeError
      return overrides.describe ?? {
        columns: [{ name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 }],
        indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['id'] }],
        foreignKeys: [],
      }
    },
    async runStatements(options) {
      calls.runStatements.push(options)
      if (overrides.runStatements !== undefined) return await overrides.runStatements(options)
      return options.statements.map((_, index) => statementResult(index))
    },
    async close() {},
  }
}

/** Mongo 假适配器。 */
function mongoAdapter() {
  const calls = { find: 0, aggregate: 0, count: 0, distinct: 0 }
  const result = {
    columns: [{ name: '_id', dataType: 'ObjectId' }],
    rows: [['1']],
    rowCount: 1,
    truncated: false,
    durationMs: 1,
  }
  return {
    type: 'mongodb',
    calls,
    async test() { return { serverVersion: '7.0.0', latencyMs: 1 } },
    async listDatabases() { return [{ name: 'db' }] },
    async listSchemas() { return [{ name: 'db' }] },
    async listTables() { return [] },
    async describe() { return { columns: [], indexes: [], foreignKeys: [] } },
    async runStatements() { return [] },
    async close() {},
    mongo: {
      async find() { calls.find += 1; return result },
      async aggregate() { calls.aggregate += 1; return result },
      async count() { calls.count += 1; return 3 },
      async distinct() { calls.distinct += 1; return [1, 2, 3] },
      async write() { return { matched: 0, modified: 0, inserted: 0, deleted: 0 } },
    },
  }
}

test('Mongo：只读 pipeline 白名单拒绝写入 / 服务端 JS 阶段', () => {
  const allowed = readMongoOperation({
    op: 'aggregate',
    collection: 'users',
    pipeline: [
      { $match: { active: true } },
      { $group: { _id: '$dept', total: { $sum: 1 } } },
      { $sort: { total: -1 } },
      { $limit: 10 },
    ],
  })
  assert.equal(allowed.op, 'aggregate')

  for (const stage of [{ $out: 'copy' }, { $merge: 'copy' }, { $documents: [] }, { $where: '1' }]) {
    throwsCode(() => readMongoOperation({ op: 'aggregate', collection: 'users', pipeline: [stage] }), 'UNSUPPORTED_OPERATION')
  }
  // $function / $accumulator 可以藏在阶段内部，也要递归拒绝。
  throwsCode(() => readMongoOperation({
    op: 'aggregate',
    collection: 'users',
    pipeline: [{ $group: { _id: null, x: { $function: { body: 'return 1', args: [], lang: 'js' } } } }],
  }), 'UNSUPPORTED_OPERATION')
  throwsCode(() => readMongoOperation({
    op: 'aggregate',
    collection: 'users',
    pipeline: [{ $group: { _id: null, x: { $accumulator: { init: 'function(){}' } } } }],
  }), 'UNSUPPORTED_OPERATION')
  // 嵌套 pipeline（$facet / $lookup）同样校验。
  throwsCode(() => readMongoOperation({
    op: 'aggregate',
    collection: 'users',
    pipeline: [{ $facet: { a: [{ $out: 'copy' }] } }],
  }), 'UNSUPPORTED_OPERATION')
  throwsCode(() => readMongoOperation({
    op: 'aggregate',
    collection: 'users',
    pipeline: [{ $lookup: { from: 'b', pipeline: [{ $merge: 'copy' }], as: 'x' } }],
  }), 'UNSUPPORTED_OPERATION')

  // filter 里的 $where / $function 也要拒绝（find / count / distinct 共用）。
  for (const op of ['find', 'count', 'distinct']) {
    throwsCode(() => readMongoOperation({
      op,
      collection: 'users',
      ...(op === 'distinct' ? { field: 'name' } : {}),
      filter: { $where: 'this.admin' },
    }), 'UNSUPPORTED_OPERATION')
  }
  throwsCode(() => readMongoOperation({
    op: 'find',
    collection: 'users',
    filter: { $expr: { $function: { body: 'return true', args: [], lang: 'js' } } },
  }), 'UNSUPPORTED_OPERATION')

  // pipeline 只属于 aggregate。
  throwsCode(() => readMongoOperation({ op: 'find', collection: 'users', pipeline: [] }), 'INVALID_INPUT')
  // 被拒的操作会在真正调用驱动前返回失败信封。
  throwsCode(() => readMongoOperation({ op: 'aggregate', collection: 'users', pipeline: [{ $out: 'x' }, { $merge: 'y' }] }), 'UNSUPPORTED_OPERATION')
})

test('Mongo：危险读操作在调用适配器前被拒', async () => {
  const adapter = mongoAdapter()
  // 记录上带默认库：省略 database 时不再回落到 admin，没有默认库会直接报 INVALID_INPUT。
  const { data, adapters } = harness([record('m1', 'mongodb', { database: 'app' })])
  adapters.set('m1', adapter)

  const good = await data.query({ connectionId: 'm1', operation: { op: 'aggregate', collection: 'users', pipeline: [{ $match: {} }] } })
  assert.equal(good.ok, true)
  assert.equal(adapter.calls.aggregate, 1)

  const denied = await data.query({ connectionId: 'm1', operation: { op: 'aggregate', collection: 'users', pipeline: [{ $out: 'copy' }] } })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'UNSUPPORTED_OPERATION')
  assert.match(denied.error.message, /\$out/)
  assert.equal(adapter.calls.aggregate, 1, '被拒的 pipeline 不应调用驱动')

  const filtered = await data.query({ connectionId: 'm1', operation: { op: 'find', collection: 'users', filter: { $where: 'this.x' } } })
  assert.equal(filtered.ok, false)
  assert.equal(filtered.error.code, 'UNSUPPORTED_OPERATION')
  assert.equal(adapter.calls.find, 0, '带 $where 的 find 不应调用驱动')

  // distinct 结果按 maxRows 截断只体现在 hasMore；truncated 只由单元格 / 字节预算触发。
  const distinct = await data.query({ connectionId: 'm1', operation: { op: 'distinct', collection: 'users', field: 'name' }, maxRows: 2 })
  assert.equal(distinct.ok, true)
  assert.equal(distinct.result.rows.length, 2)
  assert.equal(distinct.result.truncated, false)
  assert.equal(distinct.result.hasMore, true)
})

test('截断标记：toResultSet 只信驱动的 truncated / hasMore', () => {
  const exact = toResultSet({ index: 0, ok: true, rows: [[1], [2]], rowCount: 2, durationMs: 1 })
  assert.equal(exact.truncated, false)
  assert.equal(exact.hasMore, undefined)
  assert.equal(exact.rowCount, 2)

  const truncated = toResultSet({ index: 0, ok: true, rows: [[1]], rowCount: 1, truncated: true, durationMs: 1 })
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.hasMore, undefined)

  const more = toResultSet({ index: 0, ok: true, rows: [[1], [2], [3]], rowCount: 3, hasMore: true, durationMs: 1 })
  assert.equal(more.truncated, false)
  assert.equal(more.hasMore, true)
})

test('SQL：读路径传 readOnly，纯读脚本也走只读事务', async () => {
  const adapter = sqlAdapter()
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const query = await data.query({ connectionId: 's1', sql: 'SELECT * FROM users' })
  assert.equal(query.ok, true)
  assert.equal(adapter.calls.runStatements.at(-1).readOnly, true)
  assert.equal(adapter.calls.runStatements.at(-1).useTransaction, false)

  const script = await data.script({ connectionId: 's1', sql: 'SELECT 1; SELECT 2' })
  assert.equal(script.ok, true)
  assert.equal(script.results.length, 2)
  assert.equal(adapter.calls.runStatements.at(-1).readOnly, true)

  // 带 WHERE 的 DELETE 仍是普通写；无 WHERE 的整表删除现在需要危险操作确认。
  const write = await data.script({ connectionId: 's1', sql: 'DELETE FROM users WHERE id = 1' })
  assert.equal(write.ok, true)
  assert.equal(adapter.calls.runStatements.at(-1).readOnly, false, '含写语句的脚本不能开只读事务')
})

test('SQL：execute 只允许单条语句，script 允许多条', async () => {
  const adapter = sqlAdapter()
  const { data, adapters, history } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const multi = await data.execute({ connectionId: 's1', sql: 'SELECT 1; SELECT 2' })
  assert.equal(multi.ok, false)
  assert.equal(multi.error.code, 'MULTIPLE_STATEMENTS')
  assert.equal(adapter.calls.runStatements.length, 0)

  // 无 WHERE 的 DELETE 判 dangerous（A-8），这里用带 WHERE 的写语句验证单语句执行。
  const single = await data.execute({ connectionId: 's1', sql: 'DELETE FROM users WHERE id = 1' })
  assert.equal(single.ok, true)
  assert.equal(single.statements.length, 1)
  assert.equal(adapter.calls.runStatements.at(-1).statements.length, 1)
  assert.ok(history.length >= 1, '成功执行应写历史')

  // DDL 仍要求危险操作确认；带 approved 时单条执行可用。
  const unapproved = await data.execute({ connectionId: 's1', sql: 'CREATE TABLE t (id int)' })
  assert.equal(unapproved.ok, false)
  assert.equal(unapproved.error.code, 'APPROVAL_REQUIRED')
  const approved = await data.execute({ connectionId: 's1', sql: 'CREATE TABLE t (id int)', approved: true })
  assert.equal(approved.ok, true)

  const script = await data.script({ connectionId: 's1', sql: 'SELECT 1; SELECT 2' })
  assert.equal(script.ok, true)
  assert.equal(adapter.calls.runStatements.at(-1).statements.length, 2)

  // 写操作未开启时 execute 照样返回错误信封，而不是 reject。
  const readOnly = sqlAdapter()
  const second = harness([record('s2', 'mysql', { allowWrites: false })])
  second.adapters.set('s2', readOnly)
  const denied = await second.data.execute({ connectionId: 's2', sql: 'DELETE FROM users' })
  assert.equal(denied.ok, false)
  assert.equal(denied.error.code, 'WRITES_DISABLED')
})

test('错误信封：坏连接 / 坏参数都返回 { ok:false } 而不是 reject', async () => {
  const { data } = harness([])
  const calls = [
    ['listDatabases', () => data.listDatabases({ connectionId: 'missing' })],
    ['query', () => data.query({ connectionId: 'missing', sql: 'SELECT 1' })],
    ['script', () => data.script({ connectionId: 'missing', sql: 'SELECT 1' })],
    ['execute', () => data.execute({ connectionId: 'missing', sql: 'SELECT 1' })],
    ['tablePage', () => data.tablePage({ connectionId: 'missing', table: 'users' })],
    ['importRows', () => data.importRows({ connectionId: 'missing', table: 'users', format: 'csv', text: 'a\n1' })],
    ['describe', () => data.describe({ connectionId: 'missing', table: 'users' })],
    ['mongoQuery', () => data.mongoQuery({ connectionId: 'missing', operation: { op: 'find', collection: 'c' } })],
  ]
  for (const [name, call] of calls) {
    const result = await call()
    assert.equal(result.ok, false, `${name} 应返回失败信封`)
    assert.equal(result.error.code, 'NOT_FOUND', `${name} 应保留 NOT_FOUND`)
  }

  const adapter = sqlAdapter()
  const { data: data2, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)
  const emptySql = await data2.query({ connectionId: 's1', sql: '   ' })
  assert.equal(emptySql.ok, false)
  assert.equal(emptySql.error.code, 'INVALID_INPUT')
})

test('分页：默认按主键排序，用户排序补主键 tiebreaker，主键缓存', async () => {
  const adapter = sqlAdapter()
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const unsorted = await data.tablePage({ connectionId: 's1', table: 'users', page: 2, pageSize: 50 })
  assert.equal(unsorted.ok, true)
  assert.match(adapter.calls.runStatements.at(-1).statements[0].sql, /ORDER BY `id` ASC LIMIT/)

  const sorted = await data.tablePage({
    connectionId: 's1',
    table: 'users',
    page: 1,
    pageSize: 50,
    sort: { column: 'name', direction: 'desc' },
  })
  assert.equal(sorted.ok, true)
  assert.match(adapter.calls.runStatements.at(-1).statements[0].sql, /ORDER BY `name` DESC, `id` ASC LIMIT/)

  // 主键缓存：两次翻页只 describe 一次。
  assert.equal(adapter.calls.describe, 1)

  // 复合主键：用户按其中一列排序时，其余主键列作为 tiebreaker。
  const composite = sqlAdapter({
    describe: {
      columns: [
        { name: 'tenant', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 1 },
        { name: 'id', dataType: 'int', nullable: false, defaultValue: null, key: 'PRI', position: 2 },
      ],
      indexes: [{ name: 'PRIMARY', unique: true, primary: true, columns: ['tenant', 'id'] }],
      foreignKeys: [],
    },
  })
  const second = harness([record('s2', 'mysql')])
  second.adapters.set('s2', composite)
  const compositePage = await second.data.tablePage({
    connectionId: 's2',
    table: 'orders',
    sort: { column: 'id', direction: 'desc' },
  })
  assert.equal(compositePage.ok, true)
  assert.match(composite.calls.runStatements[0].statements[0].sql, /ORDER BY `id` DESC, `tenant` ASC LIMIT/)

  // PostgreSQL 占位符不受 ORDER BY 追加影响（排序不占参数位）。
  const pg = sqlAdapter()
  const third = harness([record('s3', 'postgres')])
  third.adapters.set('s3', pg)
  const pgPage = await third.data.tablePage({
    connectionId: 's3',
    table: 'users',
    filters: [{ column: 'name', operator: '=', value: 'x' }],
    pageSize: 10,
  })
  assert.equal(pgPage.ok, true)
  assert.match(
    pg.calls.runStatements[0].statements[0].sql,
    /WHERE "name" = \$1 ORDER BY "id" ASC LIMIT \$2 OFFSET \$3/,
  )

  // describe 失败（视图 / 权限）不影响分页：退化为用户排序。
  const view = sqlAdapter({ describeError: new Error('no structure') })
  const fourth = harness([record('s4', 'postgres')])
  fourth.adapters.set('s4', view)
  const viewPage = await fourth.data.tablePage({ connectionId: 's4', table: 'v_users', pageSize: 10 })
  assert.equal(viewPage.ok, true)
  assert.doesNotMatch(view.calls.runStatements[0].statements[0].sql, /ORDER BY/)
})

test('分页：count 失败给 warnings，truncated 如实返回', async () => {
  const adapter = sqlAdapter({
    runStatements: async options => {
      const sql = options.statements[0].sql
      if (sql.includes('COUNT(*)')) {
        return [{ index: 0, ok: false, error: { code: 'QUERY_FAILED', message: 'count boom' }, durationMs: 1 }]
      }
      return [{ index: 0, ok: true, columns: [{ name: 'id', dataType: 'int' }], rows: [[1]], rowCount: 1, truncated: true, hasMore: true, durationMs: 1 }]
    },
  })
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const page = await data.tablePage({ connectionId: 's1', table: 'users', page: 1, pageSize: 100, count: true })
  assert.equal(page.ok, true)
  assert.equal(page.total, undefined)
  assert.equal(page.truncated, true)
  assert.equal(page.hasMore, true)
  assert.ok(Array.isArray(page.warnings))
  assert.match(page.warnings[0], /count boom/)
})

test('导入：表头 / 映射 / 目标列大小写不敏感', async () => {
  const adapter = sqlAdapter({
    describe: {
      columns: [
        { name: 'name', dataType: 'text', nullable: true, defaultValue: null, key: null, position: 1 },
        { name: 'age', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 2 },
      ],
      indexes: [],
      foreignKeys: [],
    },
  })
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  // 表头 Name/AGE 对表列 name/age：按大小写不敏感匹配，值不能丢成 NULL。
  const imported = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'Name,AGE\nBob,30\n',
    header: true,
  })
  assert.equal(imported.ok, true)
  assert.deepEqual(imported.columns, ['name', 'age'])
  const insert = adapter.calls.runStatements.at(-1).statements[0]
  assert.deepEqual(insert.params, ['Bob', 30])

  // mapping 的目标列（NAME）与源列（Name）都大小写不敏感。
  const mapped = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'Name,AGE\nSue,31\n',
    header: true,
    mapping: { NAME: 'name' },
  })
  assert.equal(mapped.ok, true)
  assert.deepEqual(mapped.columns, ['name'])
  assert.deepEqual(adapter.calls.runStatements.at(-1).statements[0].params, ['Sue'])

  const mappedSourceCase = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'Name,Age\nAnn,20\n',
    header: true,
    mapping: { age: 'Age' },
  })
  assert.equal(mappedSourceCase.ok, true)
  assert.deepEqual(adapter.calls.runStatements.at(-1).statements[0].params, [20])

  // mapping 指向不存在的表头：给出可操作错误，而不是静默写 NULL。
  const badSource = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'Name,AGE\nBob,30\n',
    header: true,
    mapping: { name: 'nickname' },
  })
  assert.equal(badSource.ok, false)
  assert.equal(badSource.error.code, 'INVALID_INPUT')
  assert.match(badSource.error.message, /nickname/)
})

test('导入：header:false 按目标列顺序位置映射', async () => {
  const adapter = sqlAdapter({
    describe: {
      columns: [
        { name: 'name', dataType: 'text', nullable: true, defaultValue: null, key: null, position: 1 },
        { name: 'age', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 2 },
      ],
      indexes: [],
      foreignKeys: [],
    },
  })
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const imported = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'Bob,30\nSue,31\n',
    header: false,
  })
  assert.equal(imported.ok, true)
  assert.deepEqual(imported.columns, ['name', 'age'])
  assert.deepEqual(adapter.calls.runStatements.at(-1).statements[0].params, ['Bob', 30, 'Sue', 31])

  // 列数超过目标表列数：明确报错并提示 mapping / 表头。
  const overflow = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'a,b,c\n',
    header: false,
  })
  assert.equal(overflow.ok, false)
  assert.equal(overflow.error.code, 'INVALID_INPUT')
  assert.match(overflow.error.message, /超过/)
  assert.match(overflow.error.hint, /mapping/)
})

test('导入：stopOnError 生效（默认整批失败，false 跳过坏行）', async () => {
  const describe = {
    columns: [
      { name: 'name', dataType: 'text', nullable: true, defaultValue: null, key: null, position: 1 },
      { name: 'age', dataType: 'int', nullable: true, defaultValue: null, key: null, position: 2 },
    ],
    indexes: [],
    foreignKeys: [],
  }
  const adapter = sqlAdapter({
    describe,
    runStatements: async options => options.statements.map((_, index) => ({
      index,
      ok: true,
      affectedRows: 1,
      durationMs: 1,
    })),
  })
  const { data, adapters } = harness([record('s1', 'mysql')])
  adapters.set('s1', adapter)

  const text = 'name,age\nok,1\nbad,2,extra\n'
  const failed = await data.importRows({ connectionId: 's1', table: 'people', format: 'csv', text, header: true })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'IMPORT_FAILED')
  assert.equal(adapter.calls.runStatements.length, 0, '默认 stopOnError 不写入任何行')

  const skipped = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text,
    header: true,
    stopOnError: false,
  })
  assert.equal(skipped.ok, true)
  assert.equal(skipped.inserted, 1)
  assert.equal(skipped.errors.length, 1)
  assert.equal(skipped.errors[0].row, 3)
  assert.match(skipped.errors[0].message, /列数/)

  // CSV 解析错误（未闭合引号）即使 stopOnError:false 也必须失败。
  const malformed = await data.importRows({
    connectionId: 's1',
    table: 'people',
    format: 'csv',
    text: 'name,age\n"unclosed,1\n',
    header: true,
    stopOnError: false,
  })
  assert.equal(malformed.ok, false)
  assert.equal(malformed.error.code, 'INVALID_INPUT')
  assert.match(malformed.error.message, /未闭合/)

  // dryRun 返回全部源行数（含坏行）与错误，便于用户预览。
  const dry = await data.importRows({ connectionId: 's1', table: 'people', format: 'csv', text, header: true, dryRun: true })
  assert.equal(dry.ok, true)
  assert.equal(dry.total, 2)
  assert.equal(dry.errors.length, 1)
})

test('值转换：定点类型保留原始字符串，整数超限也保留', () => {
  assert.equal(coerceValue('12345678901234567890.12', 'decimal(20,2)', 'postgres'), '12345678901234567890.12')
  assert.equal(coerceValue('12.50', 'money', 'postgres'), '12.50')
  assert.equal(coerceValue('12345678901234567890', 'numeric', 'postgres'), '12345678901234567890')
  assert.equal(coerceValue('9223372036854775808', 'bigint', 'postgres'), '9223372036854775808')
  assert.equal(coerceValue('42', 'int', 'postgres'), 42)
  assert.equal(coerceValue('1.5', 'double precision', 'postgres'), 1.5)
  assert.equal(coerceValue('', 'decimal(10,2)', 'mysql'), null)
  // JSON 数字输入不受影响。
  assert.equal(coerceValue(12.5, 'decimal(10,2)', 'mysql'), 12.5)
})

test('CSV：显式空值行保留，未闭合引号带行号报错', () => {
  assert.deepEqual(parseCsv('""\n'), [['']])
  assert.deepEqual(parseCsv(',\n'), [['', '']])
  assert.deepEqual(parseCsv('a\n\nb\n'), [['a'], ['b']])
  assert.deepEqual(parseCsv('"a\nb",c'), [['a\nb', 'c']])
  assert.deepEqual(parseCsv('a,""\n'), [['a', '']])

  assert.throws(
    () => parseCsv('a,"b\nc'),
    error => error instanceof DbError && error.code === 'INVALID_INPUT' && /第 1 行/.test(error.message),
  )
  assert.throws(
    () => parseCsv('x,y\n"z\n'),
    error => error instanceof DbError && /第 2 行/.test(error.message),
  )
})

test('CSV：公式注入转义与 BigInt/Date/对象安全序列化', () => {
  assert.equal(stringifyCsv([['=1+1']]), "'=1+1")
  assert.equal(stringifyCsv([['+1']]), "'+1")
  // `-` 开头的纯数值是数字而不是公式：不能加前缀，否则负数会被改写成文本。
  assert.equal(stringifyCsv([['-1']]), '-1')
  assert.equal(stringifyCsv([['-2147483648']]), '-2147483648')
  assert.equal(stringifyCsv([['-0.0000000001']]), '-0.0000000001')
  // 不是合法数值的 `-` 开头文本仍然按公式注入转义。
  assert.equal(stringifyCsv([['-1+1']]), "'-1+1")
  assert.equal(stringifyCsv([['@x']]), "'@x")
  assert.equal(stringifyCsv([['\tfoo']]), "'\tfoo")
  assert.equal(stringifyCsv([['=a,b']]), '"\'=a,b"')
  // 真正的数字 / 布尔不加公式前缀。
  assert.equal(stringifyCsv([[-5, true]]), '-5,true')

  const date = new Date('2026-01-01T00:00:00.000Z')
  assert.equal(
    stringifyCsv([[1n, date, { a: 1 }]]),
    '1,2026-01-01T00:00:00.000Z,"{""a"":1}"',
  )

  const circular = {}
  circular.self = circular
  assert.doesNotThrow(() => stringifyCsv([[circular]]))
})
