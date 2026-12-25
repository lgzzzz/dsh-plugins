/** SQLite 端到端：真实 node:sqlite + worker，覆盖浏览、查询、分页、写入、导入与只读。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '../src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '../src/host/connections.ts'
import { createHistoryStore } from '../src/host/history.ts'
import { createPoolManager } from '../src/host/pool.ts'
import { createDataService } from '../src/host/data.ts'
import { createSqliteFile } from '../src/host/sqlite-create.ts'

/** 组装一套真实服务。 */
async function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-db-sqlite-'))
  const dbPath = join(dir, 'test.db')
  assert.equal((await createSqliteFile(dbPath, true)).ok, true)
  const store = createJsonStore({
    file: join(dir, 'connections.json'),
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
  })
  await store.load()
  const history = createHistoryStore({ file: join(dir, 'history.json') })
  await history.load()
  const pool = createPoolManager()
  const connections = createConnectionsService({ store, pool })
  const data = createDataService({ connections, pool, history, now: () => new Date() })
  return { dir, dbPath, pool, connections, data, history }
}

test('SQLite：建表、浏览、查询、分页、写入、导入与只读', async () => {
  const { dir, dbPath, pool, connections, data, history } = await harness()
  try {
    const created = await connections.create({ name: 'local', type: 'sqlite', host: dbPath, allowWrites: true })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const script = await data.script({
      connectionId: id,
      sql: "CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, age INTEGER); INSERT INTO users (name, age) VALUES ('alice', 30);",
      approved: true,
    })
    assert.equal(script.ok, true)

    const tables = await data.listTables({ connectionId: id })
    assert.equal(tables.ok, true)
    assert.deepEqual(tables.tables.map(table => table.name), ['users'])

    const described = await data.describe({ connectionId: id, table: 'users' })
    assert.equal(described.ok, true)
    assert.deepEqual(described.description.columns.map(column => column.name), ['id', 'name', 'age'])
    assert.equal(described.description.columns[0].key, 'PK')

    const page = await data.tablePage({ connectionId: id, table: 'users', page: 1, pageSize: 100, count: true })
    assert.equal(page.ok, true)
    assert.equal(page.total, 1)

    const insert = await data.insertRow({ connectionId: id, table: 'users', values: { name: 'bob', age: '25' } })
    assert.equal(insert.ok, true)
    assert.equal(insert.affectedRows, 1)

    const update = await data.updateRow({ connectionId: id, table: 'users', key: { id: 1 }, changes: { name: 'alice2' } })
    assert.equal(update.ok, true)

    const query = await data.query({ connectionId: id, sql: 'SELECT id, name, age FROM users ORDER BY id' })
    assert.equal(query.ok, true)
    assert.deepEqual(query.result.rows, [[1, 'alice2', 30], [2, 'bob', 25]])

    const imported = await data.importRows({
      connectionId: id,
      table: 'users',
      format: 'csv',
      text: 'name,age\ncarol,41\ndave,19\n',
      header: true,
    })
    assert.equal(imported.ok, true)
    assert.equal(imported.inserted, 2)

    const count = await data.query({ connectionId: id, sql: 'SELECT COUNT(*) AS n FROM users' })
    assert.equal(count.result.rows[0][0], 4)

    const deleted = await data.deleteRow({ connectionId: id, table: 'users', keys: [{ id: 4 }] })
    assert.equal(deleted.ok, true)
    assert.equal(deleted.affectedRows, 1)

    const conflict = await data.updateRow({ connectionId: id, table: 'users', key: { id: 999 }, changes: { name: 'x' } })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.error.code, 'CONFLICT')

    const blocked = await data.query({ connectionId: id, sql: 'DELETE FROM users' })
    assert.equal(blocked.ok, false)
    assert.equal(blocked.error.code, 'DANGEROUS_SQL')

    assert.ok(history.list({ limit: 10 }).length >= 4)

    // 关闭写开关：服务层拒绝写入。
    await connections.update(id, { allowWrites: false })
    const denied = await data.insertRow({ connectionId: id, table: 'users', values: { name: 'x' } })
    assert.equal(denied.ok, false)
    assert.equal(denied.error.code, 'WRITES_DISABLED')
    const readOnlyQuery = await data.query({ connectionId: id, sql: 'SELECT COUNT(*) AS n FROM users' })
    assert.equal(readOnlyQuery.ok, true)
  } finally {
    await pool.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
