/**
 * 数据服务层真实数据库联调（默认跳过；未设置对应环境变量时整组用例 skip）。
 *
 * 运行方式：
 *   DSH_DB_POSTGRES_URL='postgres://user:pass@127.0.0.1:5432/db' \
 *   DSH_DB_MONGO_URL='mongodb://127.0.0.1:27017/db' \
 *   DSH_DB_MYSQL_URL='mysql://user:pass@127.0.0.1:3306/db' \
 *   node --test test/live/data.live.test.mjs
 *
 * 每个用例自建唯一名称的表 / 集合 / 视图（不依赖 seed 表的行数），结束在 finally 清理；
 * 不会复用已有业务数据。PostgreSQL 会自动探测当前账号可建表的 schema（优先 app / public / pgprobe）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { MongoClient } from 'mongodb'
import { createDataService } from '../../src/host/data.ts'
import { createPoolManager } from '../../src/host/pool.ts'

const PG_URL = process.env.DSH_DB_POSTGRES_URL
const MONGO_URL = process.env.DSH_DB_MONGO_URL
const MYSQL_URL = process.env.DSH_DB_MYSQL_URL

const TAG = `dlt_${process.pid}_${randomBytes(3).toString('hex')}`

/** 连接记录。 */
function record(id, type, url, extra = {}) {
  return {
    id,
    name: id,
    type,
    url,
    allowWrites: true,
    color: 'default',
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    ...extra,
  }
}

/** 用真实连接池创建数据服务门面（history 用内存收集器）。 */
function createHarness(records) {
  const history = []
  const pool = createPoolManager()
  const context = {
    connections: {
      requireRecord(id) {
        const found = records.find(item => item.id === id)
        if (found === undefined) throw new Error(`NOT_FOUND ${String(id)}`)
        return found
      },
    },
    history: { add: async entry => { history.push(entry) } },
    now: () => new Date(),
    pool,
  }
  return { data: createDataService(context), history, pool }
}

/* ------------------------------ PostgreSQL ------------------------------ */

const pgIdent = name => `"${String(name).replaceAll('"', '""')}"`

/** 找一个当前账号能建表的 schema（PG16 种子给 dsh 开了 app / pgprobe，PG17 开了 app）。 */
async function writablePgSchema(data, connectionId) {
  for (const schema of ['app', 'public', 'pgprobe']) {
    const probe = `${TAG}_schema_probe_${randomBytes(2).toString('hex')}`
    const created = await data.script({
      connectionId,
      sql: `CREATE TABLE ${pgIdent(schema)}.${pgIdent(probe)} (id int)`,
      approved: true,
    })
    if (!created.ok) continue
    await data.script({
      connectionId,
      sql: `DROP TABLE ${pgIdent(schema)}.${pgIdent(probe)}`,
      approved: true,
    })
    return schema
  }
  throw new Error('没有可建表的 PostgreSQL schema（尝试过 app / public / pgprobe）')
}

/** 忽略失败地丢弃测试对象（失败清理不应覆盖原断言错误）。 */
async function pgDrop(data, connectionId, targets) {
  for (const target of targets) {
    try {
      await data.script({ connectionId, sql: `DROP ${target}`, approved: true })
    } catch {
      // 清理失败不覆盖原测试错误。
    }
  }
}

test('PostgreSQL 真实库：元数据 / 分页排序筛选 / 特殊标识符 / schema / 视图', { skip: !PG_URL }, async () => {
  const { data, pool } = createHarness([record('pg', 'postgres', PG_URL)])
  const drop = []
  try {
    const schema = await writablePgSchema(data, 'pg')
    const table = `${TAG}_表 Mixed`
    const view = `${TAG}_view`
    const qualified = `${pgIdent(schema)}.${pgIdent(table)}`
    const viewQualified = `${pgIdent(schema)}.${pgIdent(view)}`
    drop.push(`VIEW IF EXISTS ${viewQualified}`, `TABLE IF EXISTS ${qualified}`)

    // 元数据
    const databases = await data.listDatabases({ connectionId: 'pg' })
    assert.equal(databases.ok, true)
    const dbName = decodeURIComponent(new URL(PG_URL).pathname.replace(/^\//, ''))
    assert.ok(databases.databases.some(item => item.name === dbName), 'listDatabases 应包含连接默认库')
    const schemas = await data.listSchemas({ connectionId: 'pg' })
    assert.equal(schemas.ok, true)
    assert.ok(schemas.schemas.some(item => item.name === schema), 'listSchemas 应包含探测到的 schema')

    const created = await data.script({
      connectionId: 'pg',
      sql: `CREATE TABLE ${qualified} (
        "id" int PRIMARY KEY,
        "order" text,
        "列 A" text,
        "n" int,
        "price" numeric(12,4),
        "tags" text[],
        "meta" jsonb,
        "data" bytea
      )`,
      approved: true,
    })
    assert.equal(created.ok, true, JSON.stringify(created.error))

    const listed = await data.listTables({ connectionId: 'pg', schema })
    assert.equal(listed.ok, true)
    const tableInfo = listed.tables.find(item => item.name === table)
    assert.equal(tableInfo?.kind, 'table')
    assert.equal(tableInfo?.schema, schema)

    const described = await data.describe({ connectionId: 'pg', schema, table })
    assert.equal(described.ok, true)
    assert.deepEqual(described.description.columns.map(c => c.name), ['id', 'order', '列 A', 'n', 'price', 'tags', 'meta', 'data'])
    assert.equal(described.description.columns.find(c => c.name === 'id')?.key, 'PK')
    assert.equal(described.description.indexes.find(i => i.primary === true)?.columns[0], 'id')
    const comment = await data.script({
      connectionId: 'pg',
      sql: `COMMENT ON COLUMN ${qualified}."order" IS '订单列'`,
      approved: true,
    })
    assert.equal(comment.ok, true, JSON.stringify(comment.error))
    const describedWithComment = await data.describe({ connectionId: 'pg', schema, table })
    assert.equal(describedWithComment.description.columns.find(c => c.name === 'order')?.comment, '订单列')

    const rows = [
      { id: 1, order: 'apple', '列 A': '甲', n: null, price: '10.5000', tags: ['a', 'b'], meta: { k: 1 }, data: '0x0102' },
      { id: 2, order: 'Banana', '列 A': '乙', n: 2, price: '2.2500', tags: [], meta: null, data: null },
      { id: 3, order: 'banana', '列 A': '丙', n: null, price: null, tags: ['x'], meta: { b: true }, data: '0x' },
      { id: 4, order: null, '列 A': '丁', n: 1, price: '-3.0000', tags: null, meta: null, data: null },
    ]
    for (const values of rows) {
      const inserted = await data.insertRow({ connectionId: 'pg', schema, table, values })
      assert.equal(inserted.ok, true, JSON.stringify(inserted.error))
      assert.equal(inserted.affectedRows, 1)
    }

    // dryRun：返回参数化 SQL 与类型转换后的参数，不写库。
    const dry = await data.insertRow({
      connectionId: 'pg',
      schema,
      table,
      dryRun: true,
      values: { id: 5, order: 'dry', '列 A': '戊', price: '12.3400', meta: { dry: true }, data: '0xdeadbeef' },
    })
    assert.equal(dry.ok, true)
    assert.ok(dry.statements[0].sql.startsWith(`INSERT INTO "${schema}"."`))
    assert.equal(dry.statements[0].params.includes('12.3400'), true, 'numeric 保留字符串')
    assert.equal(dry.statements[0].params.includes('{"dry":true}'), true, 'jsonb 序列化为 JSON 文本')
    assert.equal(dry.statements[0].params.some(value => Buffer.isBuffer(value) && value.toString('hex') === 'deadbeef'), true)
    const afterDry = await data.tablePage({ connectionId: 'pg', schema, table, count: true })
    assert.equal(afterDry.total, 4, 'dryRun 不应写入')

    // 分页：默认按主键稳定排序；恰好满页的最后一页不能谎报 hasMore。
    const page1 = await data.tablePage({ connectionId: 'pg', schema, table, page: 1, pageSize: 2, count: true, sort: { column: 'id', direction: 'asc' } })
    assert.equal(page1.ok, true)
    assert.deepEqual(page1.rows.map(row => row[0]), [1, 2])
    assert.equal(page1.hasMore, true)
    assert.equal(page1.total, 4)
    assert.equal(page1.page, 1)
    assert.equal(page1.pageSize, 2)

    const page2 = await data.tablePage({ connectionId: 'pg', schema, table, page: 2, pageSize: 2, count: true, sort: { column: 'id', direction: 'asc' } })
    assert.equal(page2.ok, true)
    assert.deepEqual(page2.rows.map(row => row[0]), [3, 4])
    assert.equal(page2.hasMore, false, '恰好满页但没有更多行')
    assert.equal(page2.total, 4)

    const desc = await data.tablePage({ connectionId: 'pg', schema, table, pageSize: 10, sort: { column: 'id', direction: 'desc' } })
    assert.deepEqual(desc.rows.map(row => row[0]), [4, 3, 2, 1])

    // PostgreSQL 排序默认：ASC NULLS LAST，DESC NULLS FIRST；其余主键列作为 tiebreaker。
    const asc = await data.tablePage({ connectionId: 'pg', schema, table, pageSize: 10, sort: { column: 'n', direction: 'asc' } })
    assert.deepEqual(asc.rows.map(row => row[0]), [4, 2, 1, 3])
    const nDesc = await data.tablePage({ connectionId: 'pg', schema, table, pageSize: 10, sort: { column: 'n', direction: 'desc' } })
    assert.deepEqual(nDesc.rows.map(row => row[0]), [1, 3, 2, 4])

    // 筛选：大小写敏感 LIKE、=、!= 排除 NULL、IS NULL / IS NOT NULL、数值比较、混合大小写列。
    const likeLower = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'order', operator: 'LIKE', value: 'ban%' }], count: true })
    assert.deepEqual(likeLower.rows.map(row => row[0]), [3])
    const likeUpper = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'order', operator: 'LIKE', value: 'B%' }], count: true })
    assert.deepEqual(likeUpper.rows.map(row => row[0]), [2])
    const neq = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'order', operator: '!=', value: 'apple' }], count: true })
    assert.deepEqual(neq.rows.map(row => row[0]), [2, 3], 'SQL 的 != 不匹配 NULL')
    assert.equal(neq.total, 2)
    const isNull = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'order', operator: 'IS NULL' }], count: true })
    assert.deepEqual(isNull.rows.map(row => row[0]), [4])
    const notNull = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'n', operator: 'IS NOT NULL' }], count: true })
    assert.deepEqual(notNull.rows.map(row => row[0]), [2, 4])
    const gt = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'n', operator: '>', value: '1' }], count: true })
    assert.deepEqual(gt.rows.map(row => row[0]), [2])
    const contains = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'order', operator: 'LIKE', value: '%an%' }], count: true })
    assert.deepEqual(contains.rows.map(row => row[0]), [2, 3], 'LIKE 包含匹配，大小写敏感')
    const specialColumn = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: '列 A', operator: '=', value: '甲' }], count: true })
    assert.deepEqual(specialColumn.rows.map(row => row[0]), [1])
    const badFilter = await data.tablePage({ connectionId: 'pg', schema, table, filters: [{ column: 'id', operator: 'BOGUS', value: '1' }] })
    assert.equal(badFilter.ok, false)
    assert.equal(badFilter.error.code, 'INVALID_INPUT')

    // 视图：列表 kind=view、describe 列、分页与计数。
    const viewCreated = await data.script({
      connectionId: 'pg',
      sql: `CREATE VIEW ${viewQualified} AS SELECT "id", "列 A" AS label FROM ${qualified}`,
      approved: true,
    })
    assert.equal(viewCreated.ok, true, JSON.stringify(viewCreated.error))
    const listedView = await data.listTables({ connectionId: 'pg', schema })
    assert.equal(listedView.tables.find(item => item.name === view)?.kind, 'view')
    const describedView = await data.describe({ connectionId: 'pg', schema, table: view })
    assert.equal(describedView.ok, true)
    assert.deepEqual(describedView.description.columns.map(c => c.name), ['id', 'label'])
    assert.equal(describedView.description.options?.tableType, 'VIEW')
    const viewPage = await data.tablePage({ connectionId: 'pg', schema, table: view, pageSize: 10, count: true, sort: { column: 'id', direction: 'asc' } })
    assert.equal(viewPage.ok, true)
    assert.deepEqual(viewPage.rows.map(row => row[0]), [1, 2, 3, 4])
    assert.equal(viewPage.total, 4)

    // 更新 / 删除：大小写不敏感对齐主键列名；特殊列名加引号。
    const updateSpecial = await data.updateRow({ connectionId: 'pg', schema, table, key: { ID: 1 }, changes: { order: 'apple2', '列 A': '甲改' } })
    assert.equal(updateSpecial.ok, true, JSON.stringify(updateSpecial.error))
    assert.equal(updateSpecial.affectedRows, 1)
    const deleteSpecial = await data.deleteRow({ connectionId: 'pg', schema, table, keys: [{ ID: 4 }] })
    assert.equal(deleteSpecial.ok, true, JSON.stringify(deleteSpecial.error))
    assert.equal(deleteSpecial.affectedRows, 1)
  } finally {
    await pgDrop(data, 'pg', drop)
    await pool.dispose()
  }
})

test('PostgreSQL 真实库：行写 / 复合主键 / 无主键 / 类型回填 / 约束错误码', { skip: !PG_URL }, async () => {
  const { data, pool } = createHarness([record('pg', 'postgres', PG_URL), record('pg-ro', 'postgres', PG_URL, { allowWrites: false })])
  const drop = []
  try {
    const schema = await writablePgSchema(data, 'pg')
    const parent = `${TAG}_parent`
    const child = `${TAG}_child`
    const comp = `${TAG}_comp`
    const nopk = `${TAG}_nopk`
    const q = name => `${pgIdent(schema)}.${pgIdent(name)}`
    drop.push(
      `TABLE IF EXISTS ${q(child)}`,
      `TABLE IF EXISTS ${q(parent)}`,
      `TABLE IF EXISTS ${q(comp)}`,
      `TABLE IF EXISTS ${q(nopk)}`,
    )

    const setup = await data.script({
      connectionId: 'pg',
      sql: `
        CREATE TABLE ${q(parent)} (id int PRIMARY KEY);
        CREATE TABLE ${q(child)} (
          id int PRIMARY KEY,
          parent_id int REFERENCES ${q(parent)}(id),
          name text NOT NULL,
          email text UNIQUE,
          qty int CHECK (qty > 0),
          price numeric(18,4),
          tags text[],
          meta jsonb,
          data bytea,
          big bigint,
          active boolean DEFAULT true,
          note text DEFAULT 'dflt'
        );
        CREATE TABLE ${q(comp)} (a int, b text, v text, PRIMARY KEY (a, b));
        CREATE TABLE ${q(nopk)} (v text);
      `,
      approved: true,
    })
    assert.equal(setup.ok, true, JSON.stringify(setup.error))

    // insertRow：参数化 + 约束 + 类型回填
    assert.equal((await data.insertRow({ connectionId: 'pg', schema, table: parent, values: { id: 1 } })).ok, true)

    const dryInsert = await data.insertRow({
      connectionId: 'pg', schema, table: child, dryRun: true,
      values: {
        id: 1, parent_id: 1, name: 'a', email: 'a@x', qty: 1,
        price: '12345678901234.5678', tags: ['x', 'y'], meta: { k: 'v' },
        data: '0xdeadbeef', big: '9007199254740993', active: true,
      },
    })
    assert.equal(dryInsert.ok, true)
    assert.ok(dryInsert.statements[0].sql.startsWith(`INSERT INTO "${schema}"."`))
    const dryParams = dryInsert.statements[0].params
    assert.ok(dryParams.includes('12345678901234.5678'))
    assert.ok(dryParams.includes('9007199254740993'))
    assert.ok(dryParams.includes('{"k":"v"}'))
    assert.ok(dryParams.some(value => Buffer.isBuffer(value) && value.toString('hex') === 'deadbeef'))
    assert.equal(dryInsert.statements[0].params.includes('dflt'), false, '未提供的 note 不进入 INSERT，走数据库 DEFAULT')

    const ins1 = await data.insertRow({
      connectionId: 'pg', schema, table: child,
      values: {
        id: 1, parent_id: 1, name: 'a', email: 'a@x', qty: 1,
        price: '12345678901234.5678', tags: ['x', 'y'], meta: { k: 'v' },
        data: '0xdeadbeef', big: '9007199254740993', active: true,
      },
    })
    assert.equal(ins1.ok, true, JSON.stringify(ins1.error))
    assert.equal(ins1.affectedRows, 1)

    const ins2 = await data.insertRow({
      connectionId: 'pg', schema, table: child,
      values: {
        id: 2, parent_id: 1, name: 'b', email: 'b@x', qty: 2,
        price: '2.25', tags: [], meta: '', data: { type: 'binary', base64: '3q2+7w==' },
        big: '-9007199254740993', active: false, note: null,
      },
    })
    assert.equal(ins2.ok, true, JSON.stringify(ins2.error))

    const stored = await data.query({
      connectionId: 'pg', schema,
      sql: `SELECT id, parent_id, name, price, tags, meta, encode(data, 'hex') AS data_hex, big, active, note
            FROM ${q(child)} ORDER BY id`,
    })
    assert.equal(stored.ok, true, JSON.stringify(stored.error))
    assert.deepEqual(stored.result.rows, [
      [1, 1, 'a', '12345678901234.5678', ['x', 'y'], { k: 'v' }, 'deadbeef', '9007199254740993', true, 'dflt'],
      [2, 1, 'b', '2.2500', [], '', 'deadbeef', '-9007199254740993', false, null],
    ])

    // 写入开关
    const disabled = await data.insertRow({ connectionId: 'pg-ro', schema, table: child, values: { id: 99, name: 'x' } })
    assert.equal(disabled.ok, false)
    assert.equal(disabled.error.code, 'WRITES_DISABLED')

    // 约束错误码透传：唯一键 / 外键 → CONFLICT；CHECK 仍是失败信封（不塌缩成成功）。
    const dupPk = await data.insertRow({ connectionId: 'pg', schema, table: child, values: { id: 1, name: 'dup' } })
    assert.equal(dupPk.ok, false)
    assert.equal(dupPk.error.code, 'CONFLICT')
    const dupEmail = await data.insertRow({ connectionId: 'pg', schema, table: child, values: { id: 3, name: 'dup2', email: 'a@x' } })
    assert.equal(dupEmail.ok, false)
    assert.equal(dupEmail.error.code, 'CONFLICT')
    const badFk = await data.insertRow({ connectionId: 'pg', schema, table: child, values: { id: 4, name: 'fk', parent_id: 999 } })
    assert.equal(badFk.ok, false)
    assert.equal(badFk.error.code, 'CONFLICT')
    const badCheck = await data.insertRow({ connectionId: 'pg', schema, table: child, values: { id: 5, name: 'chk', qty: 0 } })
    assert.equal(badCheck.ok, false)
    assert.ok(badCheck.error.message.length > 0)

    // updateRow：dryRun、大小写不敏感 key、同值更新、0 行冲突、唯一约束冲突。
    const dryUpdate = await data.updateRow({
      connectionId: 'pg', schema, table: child, dryRun: true,
      key: { ID: 1 }, changes: { name: 'a2', note: null },
    })
    assert.equal(dryUpdate.ok, true)
    assert.ok(dryUpdate.statements[0].sql.startsWith(`UPDATE "${schema}"."`))
    assert.deepEqual(dryUpdate.statements[0].params, ['a2', null, 1])

    const up1 = await data.updateRow({ connectionId: 'pg', schema, table: child, key: { ID: 1 }, changes: { name: 'a2', meta: { k: 2 } } })
    assert.equal(up1.ok, true, JSON.stringify(up1.error))
    assert.equal(up1.affectedRows, 1)
    const same = await data.updateRow({ connectionId: 'pg', schema, table: child, key: { id: 1 }, changes: { name: 'a2' } })
    assert.equal(same.ok, true, 'PostgreSQL 同值 UPDATE 仍匹配 1 行')
    assert.equal(same.affectedRows, 1)

    const missing = await data.updateRow({ connectionId: 'pg', schema, table: child, key: { id: 999 }, changes: { name: 'x' } })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'CONFLICT')
    const dupUpdate = await data.updateRow({ connectionId: 'pg', schema, table: child, key: { id: 2 }, changes: { email: 'a@x' } })
    assert.equal(dupUpdate.ok, false)
    assert.equal(dupUpdate.error.code, 'CONFLICT')
    const emptyChanges = await data.updateRow({ connectionId: 'pg', schema, table: child, key: { id: 1 }, changes: {} })
    assert.equal(emptyChanges.ok, false)
    assert.equal(emptyChanges.error.code, 'INVALID_INPUT')

    // 复合主键：缺列拒绝且不下发；全列可更新 / 删除。
    await data.script({
      connectionId: 'pg', schema,
      sql: `INSERT INTO ${q(comp)} VALUES (1, 'x', 'v1'), (1, 'y', 'v2')`,
      approved: true,
    })
    const compMissing = await data.updateRow({ connectionId: 'pg', schema, table: comp, key: { a: 1 }, changes: { v: 'nope' } })
    assert.equal(compMissing.ok, false)
    assert.equal(compMissing.error.code, 'INVALID_INPUT')
    assert.match(compMissing.error.message, /b/)
    const compOk = await data.updateRow({ connectionId: 'pg', schema, table: comp, key: { a: 1, b: 'x' }, changes: { v: 'up' } })
    assert.equal(compOk.ok, true)
    assert.equal(compOk.affectedRows, 1)
    const compDryDelete = await data.deleteRow({ connectionId: 'pg', schema, table: comp, dryRun: true, keys: [{ a: 1, b: 'y' }] })
    assert.equal(compDryDelete.ok, true)
    assert.equal(compDryDelete.statements.length, 1)
    assert.ok(compDryDelete.statements[0].sql.startsWith(`DELETE FROM "${schema}"."`))
    const compDelete = await data.deleteRow({ connectionId: 'pg', schema, table: comp, keys: [{ a: 1, b: 'y' }] })
    assert.equal(compDelete.ok, true)
    assert.equal(compDelete.affectedRows, 1)

    // 无主键：insert 允许，按行更新 / 删除拒绝。
    assert.equal((await data.insertRow({ connectionId: 'pg', schema, table: nopk, values: { v: 'a' } })).ok, true)
    const nopkUpdate = await data.updateRow({ connectionId: 'pg', schema, table: nopk, key: { v: 'a' }, changes: { v: 'b' } })
    assert.equal(nopkUpdate.ok, false)
    assert.equal(nopkUpdate.error.code, 'INVALID_INPUT')
    assert.match(nopkUpdate.error.message, /没有主键/)
    const nopkDelete = await data.deleteRow({ connectionId: 'pg', schema, table: nopk, keys: [{ v: 'a' }] })
    assert.equal(nopkDelete.ok, false)
    assert.equal(nopkDelete.error.code, 'INVALID_INPUT')

    // deleteRow：不存在的主键返回 affectedRows:0；外键限制 → CONFLICT。
    const delMissing = await data.deleteRow({ connectionId: 'pg', schema, table: child, keys: [{ id: 999 }] })
    assert.equal(delMissing.ok, true)
    assert.equal(delMissing.affectedRows, 0)
    const delFk = await data.deleteRow({ connectionId: 'pg', schema, table: parent, keys: [{ id: 1 }] })
    assert.equal(delFk.ok, false)
    assert.equal(delFk.error.code, 'CONFLICT')
    assert.equal((await data.deleteRow({ connectionId: 'pg', schema, table: child, keys: [{ id: 2 }] })).affectedRows, 1)
  } finally {
    await pgDrop(data, 'pg', drop)
    await pool.dispose()
  }
})

test('PostgreSQL 真实库：importRows（JSON / CSV / 精度 / DEFAULT vs NULL / 映射 / 回滚 / stopOnError）', { skip: !PG_URL }, async () => {
  const { data, pool } = createHarness([record('pg', 'postgres', PG_URL)])
  const drop = []
  try {
    const schema = await writablePgSchema(data, 'pg')
    const table = `${TAG}_imp`
    const q = `${pgIdent(schema)}.${pgIdent(table)}`
    drop.push(`TABLE IF EXISTS ${q}`)
    const created = await data.script({
      connectionId: 'pg',
      sql: `CREATE TABLE ${q} (
        id integer GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name text NOT NULL,
        price numeric(30,10),
        tags text[],
        meta jsonb,
        data bytea,
        big bigint,
        flag boolean,
        note text DEFAULT 'dflt',
        opt text DEFAULT 'ODEF',
        created_at timestamptz DEFAULT '2020-01-01T00:00:00Z'
      )`,
      approved: true,
    })
    assert.equal(created.ok, true, JSON.stringify(created.error))

    // 原始 JSON 文本里的超大整数 / 超长小数不能用 JS number 构造（会先丢精度）。
    const rawJson = '['
      + '{"name":"a","price":"12345678901234.5678000000","tags":["x","y"],"meta":{"k":"v"},"data":"0xdeadbeef","big":9007199254740993,"flag":"true"},'
      + '{"name":"b","price":12.5,"tags":[],"meta":null,"data":{"type":"binary","base64":"3q2+7w=="},"big":-9007199254740993,"flag":1,"note":null,"opt":"X"},'
      + '{"name":"c","meta":"","big":"5","flag":"false","opt":""},'
      + '{"name":"d","price":12345678901234567890.1234567890}'
      + ']'

    const dry = await data.importRows({ connectionId: 'pg', schema, table, format: 'json', text: rawJson, dryRun: true })
    assert.equal(dry.ok, true, JSON.stringify(dry.error))
    assert.equal(dry.total, 4)
    assert.deepEqual(dry.columns, ['name', 'price', 'tags', 'meta', 'data', 'big', 'flag', 'note', 'opt'])
    assert.deepEqual(dry.errors, [])
    assert.equal(dry.preview.length, 4)
    assert.equal(dry.preview[0][1], '12345678901234.5678000000')
    assert.equal(dry.preview[0][5], '9007199254740993', 'JSON 超大整数保留为字符串')
    assert.equal(dry.preview[1][5], '-9007199254740993')
    assert.equal(dry.preview[3][1], '12345678901234567890.1234567890', '超长小数保留原始精度')
    const countAfterDry = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${q}` })
    assert.equal(Number(countAfterDry.result.rows[0][0]), 0, 'dryRun 不写库')

    const imported = await data.importRows({ connectionId: 'pg', schema, table, format: 'json', text: rawJson })
    assert.equal(imported.ok, true, JSON.stringify(imported.error))
    assert.equal(imported.inserted, 4)
    assert.equal(imported.total, 4)
    assert.equal(imported.errorCount, undefined)
    assert.equal(imported.errors, undefined)

    const rows = await data.query({
      connectionId: 'pg', schema,
      sql: `SELECT name, price, tags, meta, encode(data, 'hex') AS data_hex, big, flag, note, opt,
                   to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_day
            FROM ${q} ORDER BY name`,
    })
    assert.equal(rows.ok, true, JSON.stringify(rows.error))
    assert.deepEqual(rows.result.rows, [
      ['a', '12345678901234.5678000000', ['x', 'y'], { k: 'v' }, 'deadbeef', '9007199254740993', true, 'dflt', 'ODEF', '2020-01-01'],
      ['b', '12.5000000000', [], null, 'deadbeef', '-9007199254740993', true, null, 'X', '2020-01-01'],
      ['c', null, null, '', null, '5', false, 'dflt', '', '2020-01-01'],
      ['d', '12345678901234567890.1234567890', null, null, null, null, null, 'dflt', 'ODEF', '2020-01-01'],
    ])

    // CSV：表头映射、空字段 → NULL（含 text 列，不升级成 ''）、列类型转换、quoted 逗号。
    const csvText = 'name,price,big,flag,tags,meta,data,note\n'
      + 'csv1,"12345.6700","9007199254740993","true","{""r"",""g""}","{""j"":1}","0x01ff",\n'
      + 'csv2,,,false,,,,x\n'
    const csvImported = await data.importRows({ connectionId: 'pg', schema, table, format: 'csv', text: csvText })
    assert.equal(csvImported.ok, true, JSON.stringify(csvImported.error))
    assert.equal(csvImported.inserted, 2)
    const csvRows = await data.query({
      connectionId: 'pg', schema,
      sql: `SELECT name, price, big, flag, tags, meta, encode(data, 'hex') AS data_hex, note, opt
            FROM ${q} WHERE name IN ('csv1','csv2') ORDER BY name`,
    })
    assert.deepEqual(csvRows.result.rows, [
      ['csv1', '12345.6700000000', '9007199254740993', true, ['r', 'g'], { j: 1 }, '01ff', null, 'ODEF'],
      ['csv2', null, null, false, null, null, null, 'x', 'ODEF'],
    ])

    // mapping：列名映射 + 无表头按序号映射。
    const mapped = await data.importRows({
      connectionId: 'pg', schema, table, format: 'csv',
      text: 'label,other\nmapped1,mappednote\n',
      mapping: { name: 'label', note: 'other' },
    })
    assert.equal(mapped.ok, true, JSON.stringify(mapped.error))
    assert.equal(mapped.inserted, 1)
    const noHeader = await data.importRows({
      connectionId: 'pg', schema, table, format: 'csv', header: false,
      text: 'nohead,55\n',
      mapping: { name: 0, price: 1 },
    })
    assert.equal(noHeader.ok, true, JSON.stringify(noHeader.error))
    assert.equal(noHeader.inserted, 1)
    const mappedRows = await data.query({
      connectionId: 'pg', schema,
      sql: `SELECT name, price, note FROM ${q} WHERE name IN ('mapped1','nohead') ORDER BY name`,
    })
    assert.deepEqual(mappedRows.result.rows, [
      ['mapped1', null, 'mappednote'],
      ['nohead', '55.0000000000', 'dflt'],
    ])

    // 这些导入在全表 WHERE name LIKE 'dlt%' 等断言中保持独立：用唯一表名隔离，不依赖 seed。
    const badJson = '[{"name":"e1"},42,{"name":"e2"},["arr"]]'
    const beforeBad = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${q}` })
    const rejected = await data.importRows({ connectionId: 'pg', schema, table, format: 'json', text: badJson })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'IMPORT_FAILED')
    assert.match(rejected.error.detail, /第 2 行/)
    assert.match(rejected.error.detail, /第 4 行/)
    const afterReject = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${q}` })
    assert.equal(afterReject.result.rows[0][0], beforeBad.result.rows[0][0], '默认 stopOnError 整批不写')

    const skipped = await data.importRows({ connectionId: 'pg', schema, table, format: 'json', text: badJson, stopOnError: false })
    assert.equal(skipped.ok, true, JSON.stringify(skipped.error))
    assert.equal(skipped.inserted, 2)
    assert.deepEqual(skipped.errors.map(item => item.row), [2, 4])
    assert.equal(skipped.errorCount, 2)
    const partial = await data.query({ connectionId: 'pg', schema, sql: `SELECT name FROM ${q} WHERE name IN ('e1','e2') ORDER BY name` })
    assert.deepEqual(partial.result.rows, [['e1'], ['e2']])

    // 数据库级错误（唯一键）即便 stopOnError:false 也整批回滚；错误信息映射回源行号。
    const dbRejected = await data.importRows({
      connectionId: 'pg', schema, table, format: 'json',
      text: '[{"id":99001,"name":"dup1"},{"id":99001,"name":"dup2"}]',
      stopOnError: false,
    })
    assert.equal(dbRejected.ok, false)
    assert.equal(dbRejected.error.code, 'IMPORT_FAILED')
    assert.match(dbRejected.error.detail, /整批已回滚/)
    const noDup = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${q} WHERE id = 99001` })
    assert.equal(Number(noDup.result.rows[0][0]), 0)

    // dryRun 错误列表同样截断到 100 条并带 errorCount / errorsTruncated。
    const manyBad = '[{"name":"ok"},' + Array.from({ length: 105 }, () => '1').join(',') + ']'
    const dryMany = await data.importRows({ connectionId: 'pg', schema, table, format: 'json', text: manyBad, dryRun: true })
    assert.equal(dryMany.ok, true)
    assert.equal(dryMany.total, 106)
    assert.deepEqual(dryMany.preview, [['ok']])
    assert.equal(dryMany.errors.length, 100)
    assert.equal(dryMany.errorCount, 105)
    assert.equal(dryMany.errorsTruncated, true)

    const unknownColumn = await data.importRows({
      connectionId: 'pg', schema, table, format: 'json', text: '[{"name":"x","bogus":1}]',
    })
    assert.equal(unknownColumn.ok, false)
    assert.equal(unknownColumn.error.code, 'INVALID_INPUT')
    assert.equal(unknownColumn.error.field, 'mapping')
  } finally {
    await pgDrop(data, 'pg', drop)
    await pool.dispose()
  }
})

test('PostgreSQL 真实库：script / execute（事务提交回滚、PG DDL、maxAffectedRows、useTransaction:false）', { skip: !PG_URL }, async () => {
  const { data, history, pool } = createHarness([record('pg', 'postgres', PG_URL)])
  const cleanup = []
  try {
    const schema = await writablePgSchema(data, 'pg')
    const table = `${TAG}_tx`
    const big = `${TAG}_big`
    const qTable = `${pgIdent(schema)}.${pgIdent(table)}`
    const qBig = `${pgIdent(schema)}.${pgIdent(big)}`
    cleanup.push(`TABLE IF EXISTS ${qBig}`, `TABLE IF EXISTS ${qTable}`)
    for (const name of [`${TAG}_ddl1`, `${TAG}_ddl2`, `${TAG}_ddl3`]) cleanup.push(`TABLE IF EXISTS ${pgIdent(schema)}.${pgIdent(name)}`)

    const setup = await data.script({
      connectionId: 'pg', schema,
      sql: `CREATE TABLE ${qTable} (id int PRIMARY KEY, v text); CREATE TABLE ${qBig} (id int PRIMARY KEY, v int);`,
      approved: true,
    })
    assert.equal(setup.ok, true, JSON.stringify(setup.error))

    // 多语句成功提交。
    const okScript = await data.script({
      connectionId: 'pg', schema,
      sql: `INSERT INTO ${pgIdent(table)} VALUES (1, 'a'); INSERT INTO ${pgIdent(table)} VALUES (2, 'b');`,
    })
    assert.equal(okScript.ok, true, JSON.stringify(okScript.error))
    assert.equal(okScript.failedCount, 0)
    assert.equal(okScript.rolledBack, false)
    assert.equal(okScript.useTransaction, true)
    assert.equal(okScript.results.length, 2)

    // schema 参数：未限定表名按 search_path 解析到目标 schema（PG 驱动 SET search_path）。
    const scoped = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)}` })
    assert.equal(scoped.ok, true, JSON.stringify(scoped.error))
    assert.equal(Number(scoped.result.rows[0][0]), 2)
    if (schema !== 'public') {
      const unscoped = await data.query({ connectionId: 'pg', sql: `SELECT count(*) AS n FROM ${pgIdent(table)}` })
      assert.equal(unscoped.ok, false)
    }

    // execute 单语句限制；只读查询拒绝写；失败信封与逐条结果。
    const multi = await data.execute({ connectionId: 'pg', schema, sql: 'SELECT 1; SELECT 2' })
    assert.equal(multi.ok, false)
    assert.equal(multi.error.code, 'MULTIPLE_STATEMENTS')
    const single = await data.execute({ connectionId: 'pg', sql: 'SELECT 1 AS n' })
    assert.equal(single.ok, true)
    assert.deepEqual(single.results[0].rows, [[1]])
    const readonlyDenied = await data.query({ connectionId: 'pg', sql: `DELETE FROM ${qTable}` })
    assert.equal(readonlyDenied.ok, false)
    assert.equal(readonlyDenied.error.code, 'DANGEROUS_SQL')

    const failed = await data.script({
      connectionId: 'pg', schema,
      sql: `INSERT INTO ${pgIdent(table)} VALUES (3, 'c'); INSERT INTO ${pgIdent(table)} VALUES (3, 'dup');`,
    })
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(failed.failedCount, 1)
    assert.equal(failed.rolledBack, true)
    assert.equal(failed.irreversible, undefined)
    assert.match(failed.error.hint, /没有留下变更/)
    assert.equal(failed.results[0].ok, true)
    assert.equal(failed.results[1].ok, false)
    assert.equal(failed.results[1].error.code, 'CONFLICT', '语句结果保留驱动稳定错误码')
    assert.equal(history.at(-1).ok, false)
    assert.equal(history.at(-1).errorCode, 'SCRIPT_PARTIAL_FAILURE')
    const no3 = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)} WHERE id = 3` })
    assert.equal(Number(no3.result.rows[0][0]), 0, '失败事务整批回滚')

    // PG 事务内 DDL 可随事务回滚：不应标 irreversible。
    const ddl1 = `${TAG}_ddl1`
    const rolledDdl = await data.script({
      connectionId: 'pg', schema, approved: true,
      sql: `CREATE TABLE ${pgIdent(schema)}.${pgIdent(ddl1)} (id int); INSERT INTO ${pgIdent(schema)}.${pgIdent(ddl1)} VALUES (1); INSERT INTO ${pgIdent(schema)}.${pgIdent(ddl1)} VALUES (bad);`,
    })
    assert.equal(rolledDdl.ok, false)
    assert.equal(rolledDdl.failedCount, 1)
    assert.equal(rolledDdl.rolledBack, true)
    assert.equal(rolledDdl.irreversible, undefined, 'PG DDL 随事务回滚')
    const ddl1Exists = await data.query({ connectionId: 'pg', sql: `SELECT to_regclass('${pgIdent(schema)}.${pgIdent(ddl1)}') IS NULL AS absent` })
    assert.deepEqual(ddl1Exists.result.rows, [[true]])

    // PG DDL + 显式 COMMIT 后再失败：DDL 已提交，必须标 irreversible。
    const ddl2 = `${TAG}_ddl2`
    const committedDdl = await data.script({
      connectionId: 'pg', schema, approved: true,
      sql: `CREATE TABLE ${pgIdent(schema)}.${pgIdent(ddl2)} (id int); COMMIT; INSERT INTO ${pgIdent(schema)}.${pgIdent(ddl2)} VALUES (bad);`,
    })
    assert.equal(committedDdl.ok, false)
    assert.equal(committedDdl.failedCount, 1)
    assert.equal(committedDdl.rolledBack, true)
    assert.equal(committedDdl.irreversible, true)
    assert.doesNotMatch(committedDdl.error.hint, /没有留下变更/)
    const ddl2Exists = await data.query({ connectionId: 'pg', sql: `SELECT to_regclass('${pgIdent(schema)}.${pgIdent(ddl2)}') IS NOT NULL AS present` })
    assert.deepEqual(ddl2Exists.result.rows, [[true]])

    // PG useTransaction:false 的 DDL 立即生效：后续失败不可回滚。
    const ddl3 = `${TAG}_ddl3`
    const autoDdl = await data.script({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `CREATE TABLE ${pgIdent(schema)}.${pgIdent(ddl3)} (id int); INSERT INTO ${pgIdent(schema)}.${pgIdent(ddl3)} VALUES (bad);`,
    })
    assert.equal(autoDdl.ok, false)
    assert.equal(autoDdl.rolledBack, false)
    assert.equal(autoDdl.irreversible, true)
    assert.doesNotMatch(autoDdl.error.hint, /没有留下变更/)
    const ddl3Exists = await data.query({ connectionId: 'pg', sql: `SELECT to_regclass('${pgIdent(schema)}.${pgIdent(ddl3)}') IS NOT NULL AS present` })
    assert.deepEqual(ddl3Exists.result.rows, [[true]])

    // PG useTransaction:false + 显式 BEGIN 失败：driver 已回滚事务，rolledBack 必须为 true。
    const begunFailed = await data.script({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `BEGIN; INSERT INTO ${pgIdent(table)} VALUES (10, 'x'); INSERT INTO ${pgIdent(table)} VALUES (10, 'dup');`,
    })
    assert.equal(begunFailed.ok, false)
    assert.equal(begunFailed.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(begunFailed.failedCount, 1)
    assert.equal(begunFailed.rolledBack, true, 'driver 已回滚显式 BEGIN 的事务')
    assert.equal(begunFailed.irreversible, undefined)
    assert.match(begunFailed.error.hint, /没有留下变更/)
    const no10 = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)} WHERE id = 10` })
    assert.equal(Number(no10.result.rows[0][0]), 0)

    // useTransaction:false + BEGIN 没有 COMMIT：driver 主动回滚并拒绝伪装成功。
    const uncommitted = await data.script({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `BEGIN; INSERT INTO ${pgIdent(table)} VALUES (11, 'x');`,
    })
    assert.equal(uncommitted.ok, false)
    assert.equal(uncommitted.error.code, 'QUERY_FAILED')
    assert.match(uncommitted.error.message, /未提交的事务/)
    const no11 = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)} WHERE id = 11` })
    assert.equal(Number(no11.result.rows[0][0]), 0)

    // useTransaction:false 的写入逐条自动提交：失败前的行已落库，必须标 irreversible 且不谎称已回滚。
    const autoWriteFailed = await data.script({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `INSERT INTO ${pgIdent(table)} VALUES (20, 'auto'); INSERT INTO ${pgIdent(table)} VALUES (20, 'dup');`,
    })
    assert.equal(autoWriteFailed.ok, false)
    assert.equal(autoWriteFailed.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(autoWriteFailed.failedCount, 1)
    assert.equal(autoWriteFailed.rolledBack, false)
    assert.equal(autoWriteFailed.irreversible, true)
    assert.doesNotMatch(autoWriteFailed.error.hint, /没有留下变更/)
    const auto20 = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)} WHERE id = 20` })
    assert.equal(Number(auto20.result.rows[0][0]), 1)

    // 事务内超过 500 行：回滚，库内计数不变。
    const bulk = await data.execute({
      connectionId: 'pg', schema,
      sql: `INSERT INTO ${pgIdent(table)} SELECT g, 'bulk' FROM generate_series(100, 600) g`,
    })
    assert.equal(bulk.ok, false)
    assert.equal(bulk.error.code, 'MULTI_ROW_AFFECTED')
    const bulkCount = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${pgIdent(table)} WHERE id >= 100` })
    assert.equal(Number(bulkCount.result.rows[0][0]), 0)

    // 种 600 行（两次 300 行，各自低于 500）：验证 useTransaction:false 的执行前估算。
    const seed1 = await data.script({ connectionId: 'pg', schema, sql: `INSERT INTO ${pgIdent(big)} SELECT g, 0 FROM generate_series(1, 300) g;`, approved: true })
    const seed2 = await data.script({ connectionId: 'pg', schema, sql: `INSERT INTO ${pgIdent(big)} SELECT g, 0 FROM generate_series(301, 600) g;`, approved: true })
    assert.equal(seed1.ok, true, JSON.stringify(seed1.error))
    assert.equal(seed2.ok, true, JSON.stringify(seed2.error))

    const updateBig = await data.execute({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `UPDATE ${qBig} SET v = 1 WHERE id <= 600`,
    })
    assert.equal(updateBig.ok, false)
    assert.equal(updateBig.error.code, 'MULTI_ROW_AFFECTED')
    assert.match(updateBig.error.message, /预估/)
    assert.match(updateBig.error.detail ?? '', /maxAffectedRows=500/)
    const unchangedBig = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n, sum(v) AS total FROM ${qBig}` })
    assert.deepEqual(unchangedBig.result.rows.map(row => row.map(String)), [['600', '0']], '预估超限必须在执行前拒绝')

    const updateSmall = await data.execute({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `UPDATE ${qBig} SET v = 1 WHERE id <= 2`,
    })
    assert.equal(updateSmall.ok, true, JSON.stringify(updateSmall.error))

    const deleteBig = await data.execute({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `DELETE FROM ${qBig} WHERE id <= 600`,
    })
    assert.equal(deleteBig.ok, false)
    assert.equal(deleteBig.error.code, 'MULTI_ROW_AFFECTED')
    assert.match(deleteBig.error.message, /预估/)

    const insertSelectOk = await data.execute({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `INSERT INTO ${qBig} SELECT g, 1 FROM generate_series(1000, 1002) g`,
    })
    assert.equal(insertSelectOk.ok, true, JSON.stringify(insertSelectOk.error))
    const insertSelectBig = await data.execute({
      connectionId: 'pg', schema, approved: true, useTransaction: false,
      sql: `INSERT INTO ${qBig} SELECT g, 1 FROM generate_series(2000, 2599) g`,
    })
    assert.equal(insertSelectBig.ok, false)
    assert.equal(insertSelectBig.error.code, 'MULTI_ROW_AFFECTED')
    const finalBig = await data.query({ connectionId: 'pg', schema, sql: `SELECT count(*) AS n FROM ${qBig}` })
    assert.equal(Number(finalBig.result.rows[0][0]), 603, '仅 2 行更新 + 3 行 INSERT SELECT 生效')

    // execute 语法 / 缺表错误信封与历史。
    const missingTable = await data.execute({ connectionId: 'pg', sql: 'SELECT * FROM no_such_table_xyz' })
    assert.equal(missingTable.ok, false)
    assert.equal(missingTable.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(missingTable.failedCount, 1)
    assert.equal(missingTable.results[0].ok, false)
    assert.equal(missingTable.results[0].error.code, 'QUERY_FAILED')
    assert.match(missingTable.results[0].error.message, /表不存在/)
    const missingTableQuery = await data.query({ connectionId: 'pg', sql: 'SELECT * FROM no_such_table_xyz' })
    assert.equal(missingTableQuery.ok, false)
    assert.equal(missingTableQuery.error.code, 'QUERY_FAILED')
    assert.match(missingTableQuery.error.message, /表不存在/)
  } finally {
    await pgDrop(data, 'pg', cleanup)
    await pool.dispose()
  }
})

/* -------------------------------- MongoDB -------------------------------- */

test('MongoDB 真实库：查询 / 聚合 / EJSON / 分页 / distinct / 写入 / validator', { skip: !MONGO_URL }, async () => {
  const dbName = decodeURIComponent(new URL(MONGO_URL).pathname.replace(/^\//, '')) || 'test'
  const client = new MongoClient(MONGO_URL)
  await client.connect()
  const db = client.db(dbName)
  const coll = `${TAG}_docs`
  const vcoll = `${TAG}_validator`
  const { data, pool } = createHarness([
    record('mg', 'mongodb', MONGO_URL),
    record('mg-ro', 'mongodb', MONGO_URL, { allowWrites: false }),
  ])
  try {
    await db.collection(coll).drop().catch(() => {})
    await db.collection(vcoll).drop().catch(() => {})
    await db.createCollection(vcoll, {
      validator: {
        $jsonSchema: {
          bsonType: 'object',
          required: ['x'],
          properties: { x: { bsonType: 'int' } },
        },
      },
    })

    // 元数据（真实库）：库列表 / schema（库即 schema） / 集合列表 / describe 占位列 + _id 索引。
    const dbs = await data.listDatabases({ connectionId: 'mg' })
    assert.equal(dbs.ok, true, JSON.stringify(dbs.error))
    assert.ok(dbs.databases.some(item => item.name === dbName))
    const schemas = await data.listSchemas({ connectionId: 'mg', database: dbName })
    assert.equal(schemas.ok, true)
    assert.deepEqual(schemas.schemas, [{ name: dbName }])
    const beforeList = await data.listTables({ connectionId: 'mg', database: dbName })
    assert.equal(beforeList.ok, true)
    assert.ok(beforeList.tables.some(item => item.name === vcoll && item.kind === 'collection'))
    const beforeDescribe = await data.describe({ connectionId: 'mg', database: dbName, table: vcoll })
    assert.equal(beforeDescribe.ok, true)
    assert.deepEqual(beforeDescribe.description.columns.map(c => c.name), ['_id'])
    assert.equal(beforeDescribe.description.indexes[0].name, '_id_')
    assert.equal(typeof beforeDescribe.description.options, 'object')
    const adminRead = await data.mongoQuery({
      connectionId: 'mg', database: 'admin',
      operation: { op: 'find', collection: 'system.version' },
    })
    assert.equal(adminRead.ok, true, JSON.stringify(adminRead.error))
    assert.ok(adminRead.result.rowCount >= 1, '显式 database 覆盖默认库')

    // 写入 EJSON 文档（Decimal128 / Date / Binary / Long / Timestamp / 数组 / null）。
    const at1 = '2026-01-02T03:04:05.000Z'
    const at2 = '2026-02-02T03:04:05.000Z'
    const inserted = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: {
        op: 'insertMany',
        collection: coll,
        documents: [
          {
            _id: 'a', marker: TAG, name: 'alpha', price: { $numberDecimal: '12.50' }, qty: 2,
            at: { $date: at1 }, bin: { $binary: { base64: 'AQID', subType: '00' } },
            big: { $numberLong: '9007199254740993' }, ts: { $timestamp: { t: 1700000000, i: 2 } },
            tags: ['x', 'y'], nested: { k: 1 },
          },
          { _id: 'b', marker: TAG, name: 'beta', price: { $numberDecimal: '3.25' }, qty: 5, at: { $date: at2 } },
          { _id: 'c', marker: TAG, name: 'gamma', price: null, qty: 1, bigText: 'L'.repeat(70000) },
        ],
      },
    })
    assert.equal(inserted.ok, true, JSON.stringify(inserted.error))
    assert.equal(inserted.inserted, 3)
    assert.equal(inserted.matched, 0)
    assert.equal(inserted.modified, 0)
    assert.equal(inserted.deleted, 0)

    // find：排序 / 投影 / 分页 / limit / maxRows / EJSON 值保真 / 长字符串截断。
    const all = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, sort: { name: 1 } },
    })
    assert.equal(all.ok, true, JSON.stringify(all.error))
    assert.equal(all.result.rowCount, 3)
    assert.equal(all.result.columns[0].name, '_id')
    assert.deepEqual(all.result.rows.map(row => row[all.result.columns.findIndex(c => c.name === 'name')]), ['alpha', 'beta', 'gamma'])
    const alphaRow = Object.fromEntries(all.result.columns.map((column, index) => [column.name, all.result.rows[0][index]]))
    assert.deepEqual(alphaRow, {
      _id: 'a', marker: TAG, name: 'alpha', price: { $numberDecimal: '12.50' }, qty: { $numberInt: '2' },
      at: { $date: { $numberLong: String(Date.parse(at1)) } },
      bin: { $binary: { base64: 'AQID', subType: '00' } },
      big: { $numberLong: '9007199254740993' },
      ts: { $timestamp: { t: 1700000000, i: 2 } },
      tags: ['x', 'y'], nested: { k: { $numberInt: '1' } }, bigText: null,
    })

    const filtered = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { price: { $numberDecimal: '12.50' } } },
    })
    assert.equal(filtered.ok, true, JSON.stringify(filtered.error))
    assert.deepEqual(filtered.result.rows.map(row => row[0]), ['a'])
    const dateFiltered = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { at: { $gte: { $date: '2026-01-15T00:00:00Z' } } } },
    })
    assert.equal(dateFiltered.ok, true, JSON.stringify(dateFiltered.error))
    assert.deepEqual(dateFiltered.result.rows.map(row => row[0]), ['b'])
    const oidHex = '0123456789abcdef01234567'
    assert.equal((await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'insertOne', collection: coll, document: { _id: 'd', marker: TAG, name: 'ejson', oid: { $oid: oidHex }, dec: { $numberDecimal: '1.2300' }, long: { $numberLong: '9007199254740993' }, bin: { $binary: { base64: 'AQID', subType: '00' } }, at: { $date: '2026-03-01T00:00:00Z' }, ts: { $timestamp: { t: 1700000001, i: 3 } } } },
    })).ok, true)
    const oidFiltered = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { oid: { $oid: oidHex } } },
    })
    assert.equal(oidFiltered.ok, true, JSON.stringify(oidFiltered.error))
    assert.equal(oidFiltered.result.rowCount, 1)
    const ejsonRow = Object.fromEntries(oidFiltered.result.columns.map((column, index) => [column.name, oidFiltered.result.rows[0][index]]))
    assert.deepEqual(ejsonRow.oid, { $oid: oidHex })
    assert.deepEqual(ejsonRow.dec, { $numberDecimal: '1.2300' })
    assert.deepEqual(ejsonRow.long, { $numberLong: '9007199254740993' })
    assert.deepEqual(ejsonRow.bin, { $binary: { base64: 'AQID', subType: '00' } })
    assert.deepEqual(ejsonRow.at, { $date: { $numberLong: String(Date.parse('2026-03-01T00:00:00.000Z')) } })
    assert.deepEqual(ejsonRow.ts, { $timestamp: { t: 1700000001, i: 3 } })

    const longFind = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { _id: 'c' } },
    })
    assert.equal(longFind.ok, true, JSON.stringify(longFind.error))
    const longCell = longFind.result.rows[0][longFind.result.columns.findIndex(c => c.name === 'bigText')]
    assert.equal(longCell.length, 65548)
    assert.match(longCell, /…\[truncated\]$/)
    assert.equal(longFind.result.truncated, true)
    assert.equal(longFind.result.hasMore, undefined)

    const limited = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { marker: TAG }, sort: { name: 1 }, limit: 2 },
    })
    assert.equal(limited.ok, true, JSON.stringify(limited.error))
    assert.equal(limited.result.rowCount, 2)
    assert.equal(limited.result.hasMore, true)
    assert.equal(limited.result.truncated, false)
    const skipped = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { marker: TAG }, sort: { name: 1 }, skip: 2, limit: 1 },
    })
    assert.equal(skipped.ok, true, JSON.stringify(skipped.error))
    assert.equal(skipped.result.rowCount, 1)
    assert.equal(skipped.result.rows[0][skipped.result.columns.findIndex(c => c.name === 'name')], 'ejson')
    assert.equal(skipped.result.hasMore, true)
    const capped = await data.mongoQuery({
      connectionId: 'mg', database: dbName, maxRows: 2,
      operation: { op: 'find', collection: coll, filter: { marker: TAG }, sort: { name: 1 } },
    })
    assert.equal(capped.ok, true, JSON.stringify(capped.error))
    assert.equal(capped.result.rowCount, 2)
    assert.equal(capped.result.hasMore, true)
    assert.equal(capped.result.truncated, false)
    const projected = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'find', collection: coll, filter: { _id: 'a' }, projection: { _id: 0, name: 1 } },
    })
    assert.equal(projected.ok, true, JSON.stringify(projected.error))
    assert.deepEqual(projected.result.columns.map(c => c.name), ['name'])
    assert.deepEqual(projected.result.rows, [['alpha']])

    // count / distinct
    const countAll = await data.mongoQuery({ connectionId: 'mg', database: dbName, operation: { op: 'count', collection: coll, filter: { marker: TAG } } })
    assert.equal(countAll.ok, true)
    assert.deepEqual(countAll.result.columns, [{ name: 'count', dataType: 'number' }])
    assert.deepEqual(countAll.result.rows, [[4]])
    const countDec = await data.mongoQuery({ connectionId: 'mg', database: dbName, operation: { op: 'count', collection: coll, filter: { price: { $numberDecimal: '3.25' } } } })
    assert.equal(countDec.ok, true, JSON.stringify(countDec.error))
    assert.deepEqual(countDec.result.rows, [[1]])

    const distinctNames = await data.mongoQuery({
      connectionId: 'mg', database: dbName, maxRows: 10,
      operation: { op: 'distinct', collection: coll, field: 'name', filter: { marker: TAG } },
    })
    assert.equal(distinctNames.ok, true, JSON.stringify(distinctNames.error))
    assert.deepEqual([...distinctNames.result.rows.map(row => row[0])].sort(), ['alpha', 'beta', 'ejson', 'gamma'])
    assert.equal(distinctNames.result.truncated, false)
    assert.equal(distinctNames.result.hasMore, undefined)
    const distinctLimited = await data.mongoQuery({
      connectionId: 'mg', database: dbName, maxRows: 2,
      operation: { op: 'distinct', collection: coll, field: 'name', filter: { marker: TAG } },
    })
    assert.equal(distinctLimited.ok, true)
    assert.equal(distinctLimited.result.rowCount, 2)
    assert.equal(distinctLimited.result.hasMore, true)
    assert.equal(distinctLimited.result.truncated, false, '行数上限只报 hasMore，不报 truncated')
    const distinctLong = await data.mongoQuery({
      connectionId: 'mg', database: dbName, maxRows: 5,
      operation: { op: 'distinct', collection: coll, field: 'bigText' },
    })
    assert.equal(distinctLong.ok, true, JSON.stringify(distinctLong.error))
    assert.equal(distinctLong.result.rows.length, 1)
    assert.equal(distinctLong.result.rows[0][0].length, 65548)
    assert.match(distinctLong.result.rows[0][0], /…\[truncated\]$/)
    assert.equal(distinctLong.result.truncated, true)
    assert.equal(distinctLong.result.hasMore, undefined)
    const distinctPrices = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'distinct', collection: coll, field: 'price', filter: { marker: TAG } },
    })
    assert.equal(distinctPrices.ok, true, JSON.stringify(distinctPrices.error))
    const priceValues = distinctPrices.result.rows.map(row => row[0])
    assert.ok(priceValues.some(value => value !== null && typeof value === 'object' && value.$numberDecimal === '12.50'))
    assert.ok(priceValues.some(value => value === null))

    // aggregate：EJSON 阶段值 / 排序 / 截断 / 白名单
    const agg = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: {
        op: 'aggregate', collection: coll,
        pipeline: [
          { $match: { marker: TAG, at: { $gte: { $date: '2026-01-15T00:00:00Z' } } } },
          { $sort: { name: 1 } },
          { $project: { _id: 0, name: 1 } },
        ],
      },
    })
    assert.equal(agg.ok, true, JSON.stringify(agg.error))
    assert.deepEqual(agg.result.columns.map(c => c.name), ['name'])
    assert.deepEqual(agg.result.rows, [['beta'], ['ejson']])
    const aggLimited = await data.mongoQuery({
      connectionId: 'mg', database: dbName, maxRows: 1,
      operation: {
        op: 'aggregate', collection: coll,
        pipeline: [
          { $match: { marker: TAG } },
          { $sort: { name: 1 } },
          { $project: { _id: 0, name: 1 } },
        ],
      },
    })
    assert.equal(aggLimited.ok, true, JSON.stringify(aggLimited.error))
    assert.equal(aggLimited.result.rowCount, 1)
    assert.equal(aggLimited.result.hasMore, true)
    assert.equal(aggLimited.result.truncated, false)
    const aggDenied = await data.mongoQuery({
      connectionId: 'mg', database: dbName,
      operation: { op: 'aggregate', collection: coll, pipeline: [{ $out: 'x' }] },
    })
    assert.equal(aggDenied.ok, false)
    assert.equal(aggDenied.error.code, 'UNSUPPORTED_OPERATION')

    // 写入：审批 / 只读开关 / EJSON filter / update / replace / upsert / delete。
    const writeDisabled = await data.mongoWrite({
      connectionId: 'mg-ro', database: dbName,
      operation: { op: 'insertOne', collection: coll, document: { _id: 'ro' } },
    })
    assert.equal(writeDisabled.ok, false)
    assert.equal(writeDisabled.error.code, 'WRITES_DISABLED')

    const dupKey = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'insertOne', collection: coll, document: { _id: 'a', marker: TAG } },
    })
    assert.equal(dupKey.ok, false)
    assert.equal(dupKey.error.code, 'CONFLICT')

    const noApproval = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'updateOne', collection: coll, filter: { _id: 'a' }, update: { $set: { name: 'no' } } },
    })
    assert.equal(noApproval.ok, false)
    assert.equal(noApproval.error.code, 'APPROVAL_REQUIRED')

    const updated = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateOne', collection: coll, filter: { _id: 'd' }, update: { $set: { name: 'ejson2', dec: { $numberDecimal: '2.50' } } } },
    })
    assert.equal(updated.ok, true, JSON.stringify(updated.error))
    assert.equal(updated.matched, 1)
    assert.equal(updated.modified, 1)
    assert.equal(updated.inserted, 0)
    assert.equal(updated.deleted, 0)

    const updatedByOid = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateOne', collection: coll, filter: { oid: { $oid: oidHex } }, update: { $set: { tagged: true } } },
    })
    assert.equal(updatedByOid.ok, true, JSON.stringify(updatedByOid.error))
    assert.equal(updatedByOid.matched, 1)
    assert.equal(updatedByOid.modified, 1)
    const afterOid = await data.mongoQuery({ connectionId: 'mg', database: dbName, operation: { op: 'find', collection: coll, filter: { _id: 'd' } } })
    const rowAfterOid = Object.fromEntries(afterOid.result.columns.map((column, index) => [column.name, afterOid.result.rows[0][index]]))
    assert.equal(rowAfterOid.name, 'ejson2')
    assert.deepEqual(rowAfterOid.dec, { $numberDecimal: '2.50' })
    assert.equal(rowAfterOid.tagged, true)

    const updatedMany = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateMany', collection: coll, filter: { name: { $in: ['alpha', 'beta'] } }, update: { $set: { bulk: true } } },
    })
    assert.equal(updatedMany.ok, true, JSON.stringify(updatedMany.error))
    assert.equal(updatedMany.matched, 2)
    assert.equal(updatedMany.modified, 2)

    const replaced = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: {
        op: 'replaceOne', collection: coll, filter: { _id: 'b' },
        document: { _id: 'b', marker: TAG, name: 'replaced', at: { $date: '2026-04-01T00:00:00.000Z' } },
      },
    })
    assert.equal(replaced.ok, true, JSON.stringify(replaced.error))
    assert.equal(replaced.matched, 1)
    assert.equal(replaced.modified, 1)
    const replacedRow = await data.mongoQuery({ connectionId: 'mg', database: dbName, operation: { op: 'find', collection: coll, filter: { _id: 'b' } } })
    const rowAfterReplace = Object.fromEntries(replacedRow.result.columns.map((column, index) => [column.name, replacedRow.result.rows[0][index]]))
    assert.deepEqual(rowAfterReplace, {
      _id: 'b', marker: TAG, name: 'replaced',
      at: { $date: { $numberLong: String(Date.parse('2026-04-01T00:00:00.000Z')) } },
    })

    const upserted = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateOne', collection: coll, filter: { _id: 'u' }, update: { $set: { marker: TAG, name: 'upserted' } }, upsert: true },
    })
    assert.equal(upserted.ok, true, JSON.stringify(upserted.error))
    assert.equal(upserted.matched, 0)
    assert.equal(upserted.modified, 0)
    assert.equal(upserted.inserted, 1)

    const emptyFilter = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateOne', collection: coll, filter: {}, update: { $set: { name: 'x' } } },
    })
    assert.equal(emptyFilter.ok, false)
    assert.equal(emptyFilter.error.code, 'INVALID_INPUT')
    const whereDenied = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'updateOne', collection: coll, filter: { $where: 'true' }, update: { $set: { name: 'x' } } },
    })
    assert.equal(whereDenied.ok, false)
    assert.equal(whereDenied.error.code, 'INVALID_INPUT')

    const deleteNoApproval = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'deleteOne', collection: coll, filter: { _id: 'u' } },
    })
    assert.equal(deleteNoApproval.ok, false)
    assert.equal(deleteNoApproval.error.code, 'APPROVAL_REQUIRED')
    const deletedOne = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'deleteOne', collection: coll, filter: { _id: 'u' } },
    })
    assert.equal(deletedOne.ok, true, JSON.stringify(deletedOne.error))
    assert.equal(deletedOne.deleted, 1)
    const deletedMany = await data.mongoWrite({
      connectionId: 'mg', database: dbName, approved: true,
      operation: { op: 'deleteMany', collection: coll, filter: { marker: TAG } },
    })
    assert.equal(deletedMany.ok, true, JSON.stringify(deletedMany.error))
    assert.equal(deletedMany.deleted, 4)
    const afterDelete = await data.mongoQuery({ connectionId: 'mg', database: dbName, operation: { op: 'count', collection: coll, filter: { marker: TAG } } })
    assert.deepEqual(afterDelete.result.rows, [[0]])

    // validator 错误密钥：缺必填字段 → CONFLICT + validator 中文提示；合法文档写入成功。
    const invalidDoc = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'insertOne', collection: vcoll, document: { name: 'missing-x' } },
    })
    assert.equal(invalidDoc.ok, false)
    assert.equal(invalidDoc.error.code, 'CONFLICT')
    assert.match(invalidDoc.error.message, /validator/)
    const validDoc = await data.mongoWrite({
      connectionId: 'mg', database: dbName,
      operation: { op: 'insertOne', collection: vcoll, document: { x: { $numberInt: '1' } } },
    })
    assert.equal(validDoc.ok, true, JSON.stringify(validDoc.error))
    assert.equal(validDoc.inserted, 1)
  } finally {
    await pool.dispose()
    await db.collection(coll).drop().catch(() => {})
    await db.collection(vcoll).drop().catch(() => {})
    await client.close()
  }
})

/* --------------------------------- MySQL --------------------------------- */

const mysqlIdent = name => `\`${String(name).replaceAll('`', '``')}\``

test('MySQL 真实库（可选）：分页 / 行写 / 导入 / 错误码 / 脚本回滚与 DDL 不可回滚', { skip: !MYSQL_URL }, async () => {
  const { data, pool } = createHarness([record('my', 'mysql', MYSQL_URL)])
  const table = `${TAG}_my`
  const ddl = `${TAG}_my_ddl`
  try {
    const created = await data.script({
      connectionId: 'my',
      sql: `CREATE TABLE ${mysqlIdent(table)} (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(60) NOT NULL UNIQUE,
        price DECIMAL(12,2),
        meta JSON,
        flag BOOLEAN DEFAULT TRUE,
        note VARCHAR(60) DEFAULT 'dflt'
      )`,
      approved: true,
    })
    assert.equal(created.ok, true, JSON.stringify(created.error))

    const ins1 = await data.insertRow({ connectionId: 'my', table, values: { name: 'a', price: '12.50', meta: { k: 1 } } })
    assert.equal(ins1.ok, true, JSON.stringify(ins1.error))
    assert.equal(ins1.affectedRows, 1)
    const ins2 = await data.insertRow({ connectionId: 'my', table, values: { name: 'b', price: '2.25', meta: null, flag: false } })
    assert.equal(ins2.ok, true, JSON.stringify(ins2.error))
    const dup = await data.insertRow({ connectionId: 'my', table, values: { name: 'a' } })
    assert.equal(dup.ok, false)
    assert.equal(dup.error.code, 'CONFLICT')

    // 恰好满页的最后一页 hasMore:false；LIKE 大小写不敏感（MySQL collation）。
    const pageExact = await data.tablePage({ connectionId: 'my', table, page: 1, pageSize: 2, count: true, sort: { column: 'id', direction: 'asc' } })
    assert.equal(pageExact.ok, true, JSON.stringify(pageExact.error))
    assert.equal(pageExact.rows.length, 2)
    assert.equal(pageExact.total, 2)
    assert.equal(pageExact.hasMore, false)
    const like = await data.tablePage({ connectionId: 'my', table, filters: [{ column: 'name', operator: 'LIKE', value: 'A%' }], count: true })
    assert.equal(like.ok, true)
    assert.equal(like.total, 1)

    const updated = await data.updateRow({ connectionId: 'my', table, key: { id: 1 }, changes: { price: '3.30' } })
    assert.equal(updated.ok, true, JSON.stringify(updated.error))
    assert.equal(updated.affectedRows, 1)
    const missing = await data.updateRow({ connectionId: 'my', table, key: { id: 999 }, changes: { name: 'none' } })
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'CONFLICT')
    const dupUpdate = await data.updateRow({ connectionId: 'my', table, key: { id: 2 }, changes: { name: 'a' } })
    assert.equal(dupUpdate.ok, false)
    assert.equal(dupUpdate.error.code, 'CONFLICT')

    // JSON 导入：缺键走 DEFAULT，显式 null → NULL；数字精度保留；CSV 空字段 → NULL。
    const imported = await data.importRows({
      connectionId: 'my', table, format: 'json',
      text: '[{"name":"c","price":"1234567890.12","meta":{"x":1}},{"name":"d","flag":false,"note":null}]',
    })
    assert.equal(imported.ok, true, JSON.stringify(imported.error))
    assert.equal(imported.inserted, 2)
    const csv = await data.importRows({ connectionId: 'my', table, format: 'csv', text: 'name,price,note\ncsv1,5.50,\n' })
    assert.equal(csv.ok, true, JSON.stringify(csv.error))
    const rows = await data.query({
      connectionId: 'my',
      sql: `SELECT name, price, meta, flag, note FROM ${mysqlIdent(table)} WHERE name IN ('c','d','csv1') ORDER BY name`,
    })
    assert.equal(rows.ok, true, JSON.stringify(rows.error))
    assert.deepEqual(rows.result.rows, [
      ['c', '1234567890.12', { x: 1 }, 1, 'dflt'],
      ['csv1', '5.50', null, 1, null],
      ['d', null, null, 0, null],
    ])

    const dbRejected = await data.importRows({
      connectionId: 'my', table, format: 'json',
      text: '[{"name":"e"},{"name":"c"}]', stopOnError: false,
    })
    assert.equal(dbRejected.ok, false)
    assert.equal(dbRejected.error.code, 'IMPORT_FAILED')
    assert.match(dbRejected.error.detail, /整批已回滚/)

    // 脚本：失败事务回滚（连第一条 INSERT 一起撤销）；DDL 隐式提交标 irreversible。
    const rolled = await data.script({
      connectionId: 'my',
      sql: `INSERT INTO ${mysqlIdent(table)} (name) VALUES ('s1'); INSERT INTO ${mysqlIdent(table)} (name) VALUES ('s1');`,
      approved: true,
    })
    assert.equal(rolled.ok, false)
    assert.equal(rolled.error.code, 'SCRIPT_PARTIAL_FAILURE')
    assert.equal(rolled.failedCount, 1)
    assert.equal(rolled.rolledBack, true)
    assert.equal(rolled.irreversible, undefined)
    assert.match(rolled.error.hint, /没有留下变更/)
    const noS1 = await data.query({ connectionId: 'my', sql: `SELECT count(*) AS n FROM ${mysqlIdent(table)} WHERE name = 's1'` })
    assert.equal(Number(noS1.result.rows[0][0]), 0)

    const ddlFailed = await data.script({
      connectionId: 'my',
      sql: `CREATE TABLE ${mysqlIdent(ddl)} (id INT); INSERT INTO ${mysqlIdent(table)} (name) VALUES ('a');`,
      approved: true,
    })
    assert.equal(ddlFailed.ok, false)
    assert.equal(ddlFailed.failedCount, 1)
    assert.equal(ddlFailed.rolledBack, true)
    assert.equal(ddlFailed.irreversible, true, 'MySQL DDL 隐式提交')
    assert.doesNotMatch(ddlFailed.error.hint, /没有留下变更/)

    const deleted = await data.deleteRow({ connectionId: 'my', table, keys: [{ id: 1 }] })
    assert.equal(deleted.ok, true, JSON.stringify(deleted.error))
    assert.equal(deleted.affectedRows, 1)

    const missingTable = await data.query({ connectionId: 'my', sql: 'SELECT * FROM `no_such_table_xyz`' })
    assert.equal(missingTable.ok, false)
    assert.equal(missingTable.error.code, 'QUERY_FAILED')
    assert.match(missingTable.error.message, /表不存在/)
  } finally {
    try {
      await data.script({ connectionId: 'my', sql: `DROP TABLE IF EXISTS ${mysqlIdent(ddl)}`, approved: true })
      await data.script({ connectionId: 'my', sql: `DROP TABLE IF EXISTS ${mysqlIdent(table)}`, approved: true })
    } catch {
      // 清理失败不覆盖原测试错误。
    }
    await pool.dispose()
  }
})
