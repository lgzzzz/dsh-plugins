/** 存储与连接服务：原子写、损坏留档、CRUD 与名称冲突。 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createJsonStore, STATE_VERSION } from '../src/host/store.ts'
import { emptyConnections, sanitizeConnections, createConnectionsService } from '../src/host/connections.ts'

/** 临时目录。 */
function workspace() {
  return mkdtempSync(join(tmpdir(), 'dsh-db-test-'))
}

test('存储：写入后重载、损坏留档', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const first = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
    await first.load()
    assert.deepEqual(first.snapshot().connections, [])
    await first.update(state => ({
      ...state,
      connections: [{ id: 'c_abcdefghij', name: 'a', type: 'sqlite', host: '/tmp/a.db', allowWrites: false, color: 'default', createdAt: 'x', updatedAt: 'x' }],
    }))
    const second = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
    await second.load()
    assert.equal(second.snapshot().connections.length, 1)
    assert.equal(second.snapshot().connections[0].name, 'a')

    writeFileSync(file, '{ not json')
    const broken = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
    await broken.load()
    assert.equal(broken.snapshot().connections.length, 0)
    assert.ok(readdirSync(dir).some(name => name.includes('.corrupt-')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：CRUD、复制、删除确认', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = createJsonStore({ file, version: STATE_VERSION, empty: emptyConnections, sanitize: sanitizeConnections })
    await store.load()
    const pool = {
      run: async (_record, task) => task({ test: async () => ({ serverVersion: 'fake', latencyMs: 1 }) }),
      invalidate: async () => {},
      start: () => {},
      dispose: async () => {},
      size: () => 0,
    }
    const service = createConnectionsService({ store, pool })

    const created = await service.create({ name: 'local', type: 'sqlite', host: join(dir, 'a.db'), allowWrites: true })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const duplicateName = await service.create({ name: 'LOCAL', type: 'mysql', host: 'h' })
    assert.equal(duplicateName.ok, false)
    assert.equal(duplicateName.error.code, 'NAME_TAKEN')

    const list = await service.list({})
    assert.equal(list.ok, true)
    assert.equal(list.total, 1)
    assert.equal(list.connections[0].hasPassword, false)

    const updated = await service.update(id, { name: 'renamed', notes: 'n' })
    assert.equal(updated.ok, true)
    assert.equal(updated.connection.name, 'renamed')

    const copy = await service.duplicate(id)
    assert.equal(copy.ok, true)
    assert.equal(copy.connection.name, 'renamed 副本')

    const tested = await service.test({ id })
    assert.equal(tested.ok, true)
    assert.equal(tested.result.serverVersion, 'fake')

    const mismatch = await service.remove(id, 'wrong')
    assert.equal(mismatch.ok, false)
    assert.equal(mismatch.error.code, 'CONFIRM_MISMATCH')

    const removed = await service.remove(id, 'renamed')
    assert.equal(removed.ok, true)
    assert.equal((await service.list({})).total, 1)
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(raw.version, STATE_VERSION)
    assert.equal(raw.connections.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
