/**
 * 存储加固回归（F7：本地状态与历史）。
 *
 * 覆盖审核报告：
 *   - P1-8：两个宿主实例并发写连接文件 → 后写者不再静默整份覆盖，冲突返回 CONFLICT；
 *   - P2-34 / E-10：写临时文件后 fsync 数据、rename 后尽力 fsync 目录（用注入的 fs stub 断言顺序）；
 *   - E-4 / E-12：整份留档与「被丢弃记录」在 store.status / stateView 里可见，写盘前另存 .dropped-*；
 *   - P2-32 / E-8：历史脱敏补 Mongo JSON 键与连接串 userinfo（17 条样本）；
 *   - P2-33 / E-9：历史截断加显式标记与 `truncated: true`；
 *   - E-11：flushSync 在去抖窗口内同步落盘（宿主不 await flush 时的兜底）；
 *   - E-13：SQLite 指向已存在文件时视图标记 externalFile 并在保存时告警。
 *
 * 全部临时文件写在 /private/tmp 下，不接触真实 ~/.dsh。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import * as fsp from 'node:fs/promises'
import { join } from 'node:path'
import { LIMITS } from '../src/protocol.ts'
import { STATE_VERSION, createJsonStore, readRevision } from '../src/host/store.ts'
import {
  createConnectionsService,
  emptyConnections,
  sanitizeConnections,
} from '../src/host/connections.ts'
import {
  HISTORY_TRUNCATION_MARKER,
  createHistoryId,
  createHistoryStore,
  redactHistoryText,
  truncateHistoryText,
} from '../src/host/history.ts'
import { HISTORY_WRITE_DEBOUNCE_MS } from '../src/host/limits.ts'

/** 独立临时目录（按共享约定放 /private/tmp）。 */
function workspace() {
  return mkdtempSync(join('/private/tmp', 'dsh-db-store-hardening-'))
}

/** 一条最小可用的落盘记录。 */
function rawRecord(index) {
  return {
    id: `c_${String(index).padStart(10, '0')}`,
    name: `conn-${index}`,
    type: 'mysql',
    host: 'db.example',
    port: 3306,
    allowWrites: false,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
}

/** 构造一个连接文件 store（可注入 fs / onError）。 */
function makeStore(file, extra = {}) {
  return createJsonStore({
    file,
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
    ...extra,
  })
}

/** 连接池假实现：只记录 invalidate，不建真实驱动。 */
function fakePool() {
  return {
    run: async (_record, task) => task({ test: async () => ({ serverVersion: 'fake', latencyMs: 1 }) }),
    invalidate: async () => {},
    start: () => {},
    dispose: async () => {},
    size: () => 0,
  }
}

/** 一条历史记录。 */
function historyEntry(text, kind = 'sql') {
  return {
    id: createHistoryId(),
    connectionId: 'c_abcdefghij',
    connectionName: 'x',
    kind,
    text,
    startedAt: new Date().toISOString(),
    durationMs: 1,
    rowCount: 0,
    ok: true,
  }
}

test('P1-8：两个 store 实例并发写，后写者 CONFLICT 且不覆盖磁盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const first = makeStore(file)
    const second = makeStore(file)
    await first.load()
    await second.load()

    // 两个实例都从空状态启动（≈ 两个宿主进程各自 load 之后）。
    await first.update(state => ({
      ...state,
      connections: [...state.connections, rawRecord(1)],
    }))

    let conflict
    try {
      await second.update(state => ({
        ...state,
        connections: [...state.connections, rawRecord(2)],
      }))
      assert.fail('后写者应当收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /磁盘 revision 1/)
    assert.match(conflict.message, /本实例 revision 0/)
    assert.match(conflict.hint, /刷新/)

    // 磁盘保留先写者的内容（唯一一份连接没有消失）。
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(onDisk.connections.map(record => record.name), ['conn-1'])
    assert.equal(onDisk.revision, 1)
    // 冲突后内存已切到磁盘版本，重试即成功，且两个连接都在。
    assert.equal(second.revision, 1)
    assert.equal(second.snapshot().connections.length, 1)
    await second.update(state => ({
      ...state,
      connections: [...state.connections, rawRecord(2)],
    }))
    const merged = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(merged.connections.map(record => record.name).sort(), ['conn-1', 'conn-2'])
    assert.equal(merged.revision, 2)
    assert.equal(second.revision, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-8：revision 单调递增，旧文件没有 revision 时按 0 兼容', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    // 旧版本文件：没有 revision 字段。
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [rawRecord(1)],
    }))
    const store = makeStore(file)
    await store.load()
    assert.equal(store.revision, 0)
    assert.equal(store.status().revision, 0)
    assert.equal(readRevision('not-a-number'), 0)

    for (const expected of [1, 2, 3]) {
      await store.update(state => ({ ...state, updatedAt: state.updatedAt }))
      assert.equal(store.revision, expected)
      assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, expected)
    }
    // 另一个实例读到的是 3 而不是 0。
    const another = makeStore(file)
    await another.load()
    assert.equal(another.revision, 3)
    assert.equal(another.snapshot().connections.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-34：写临时文件后先 fsync 数据再 rename，最后尽力 fsync 目录', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const calls = []
    const fsStub = {
      readFile: path => fsp.readFile(path, 'utf8'),
      writeFile: async (path, text, mode) => { calls.push(['writeFile', path]); await fsp.writeFile(path, text, { mode }) },
      open: async (path, flags) => {
        calls.push(['open', path, flags])
        const handle = await fsp.open(path, flags)
        return {
          sync: async () => {
            calls.push(['sync', path])
            await handle.sync()
          },
          close: () => handle.close(),
        }
      },
      rename: async (from, to) => { calls.push(['rename', from, to]); await fsp.rename(from, to) },
      chmod: async (path, mode) => { calls.push(['chmod', path]); await fsp.chmod(path, mode) },
      mkdir: async (path, mode) => { await fsp.mkdir(path, { recursive: true, mode }) },
      remove: async path => { await fsp.rm(path, { force: true }) },
    }
    const store = makeStore(file, { fs: fsStub })
    await store.load()
    await store.update(state => ({ ...state, connections: [rawRecord(1)] }))

    const tmpWrite = calls.findIndex(([operation, path]) => operation === 'writeFile' && path.endsWith('.tmp'))
    const tmpSync = calls.findIndex(([operation, path]) => operation === 'sync' && path.endsWith('.tmp'))
    const renameIndex = calls.findIndex(([operation]) => operation === 'rename')
    assert.ok(tmpWrite >= 0, '应写入临时文件')
    assert.ok(tmpSync > tmpWrite, 'fsync 必须在写临时文件之后')
    assert.ok(renameIndex > tmpSync, 'fsync 必须在 rename 之前（数据先落盘再换名）')
    // 目录 fsync：open(directory, 'r') 后 sync；平台不支持时失败被吞掉，但调用顺序仍然可断言。
    assert.ok(calls.some(([operation, path, flags]) => operation === 'open' && path === dir && flags === 'r'), '应尝试 fsync 目录')
    assert.ok(calls.some(([operation, path]) => operation === 'sync' && path === dir), '应对目录句柄调用 sync')

    const tmpFiles = readdirSync(dir).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(tmpFiles, [], '临时文件不应残留')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-8：运行期间手工编辑连接文件（revision 未变）也会被拒绝覆盖', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = makeStore(file)
    await store.load()
    await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
    assert.equal(store.revision, 1)

    // 用户手工在文件里加了一条（没动 revision）：下一次任意写操作不能把它盖回去。
    const handEdited = JSON.parse(readFileSync(file, 'utf8'))
    handEdited.connections.push(rawRecord(9))
    writeFileSync(file, `${JSON.stringify(handEdited, null, 2)}\n`)

    let conflict
    try {
      await store.update(state => ({ ...state, connections: state.connections.map(record => ({ ...record, notes: 'write' })) }))
      assert.fail('手工编辑后应当收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /手工编辑/)
    // 磁盘保留手工编辑的内容（两条），且冲突后内存已切到磁盘版本。
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.connections.length, 2)
    assert.equal(store.snapshot().connections.length, 2)
    // 重试（此时已基于磁盘版本）成功，内容不丢。
    await store.update(state => ({ ...state, connections: state.connections.map(record => ({ ...record, notes: 'ok' })) }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-8：冲突经连接服务转成 CONFLICT 失败信封（HTTP 409 的上游）', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const first = makeStore(file)
    const second = makeStore(file)
    await first.load()
    await second.load()
    const serviceA = createConnectionsService({ store: first, pool: fakePool() })
    const serviceB = createConnectionsService({ store: second, pool: fakePool() })

    const created = await serviceA.create({ name: 'from-a', type: 'mysql', host: 'h' })
    assert.equal(created.ok, true)
    const rejected = await serviceB.update(created.connection.id, { notes: 'from-b' })
    assert.equal(rejected.ok, false)
    assert.equal(rejected.error.code, 'CONFLICT')
    assert.match(rejected.error.message, /revision/)
    // 磁盘仍是 A 的内容。
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.deepEqual(onDisk.connections.map(record => record.name), ['from-a'])
    // B 的下一步操作按磁盘最新版本执行。
    const retried = await serviceB.update(created.connection.id, { notes: 'from-b' })
    assert.equal(retried.ok, true)
    assert.equal(retried.connection.notes, 'from-b')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E-4：解析失败留档路径通过 status / stateView 暴露', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    writeFileSync(file, '{ 这不是 JSON')
    const messages = []
    const store = makeStore(file, { onError: message => messages.push(message) })
    await store.load()
    assert.equal(store.snapshot().connections.length, 0)
    const status = store.status()
    assert.ok(status.lastBackup, 'status 应带留档信息')
    assert.ok(status.lastBackup.file.includes('.corrupt-'))
    assert.equal(existsSync(status.lastBackup.file), true)
    assert.equal(typeof status.lastBackup.at, 'string')
    assert.equal(status.revision, 0)
    assert.ok(messages.some(message => message.includes('留档')))

    const service = createConnectionsService({ store, pool: fakePool() })
    const view = service.stateView()
    assert.equal(view.revision, 0)
    assert.deepEqual(view.lastBackup, status.lastBackup)
    assert.equal(view.droppedRecords, undefined)
    assert.deepEqual(view.connections, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E-12：脏记录逐条报错且 droppedRecords 可见，写盘前另存 .dropped-* 留档', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const original = {
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [
        rawRecord(1),
        { name: '缺少 id 的记录' },
        rawRecord(2),
        42,
      ],
    }
    writeFileSync(file, JSON.stringify(original))
    const messages = []
    const store = makeStore(file, { onError: message => messages.push(message) })
    await store.load()
    assert.equal(store.snapshot().connections.length, 2)
    assert.equal(store.status().droppedRecords, 2)
    assert.equal(messages.filter(message => message.includes('已跳过')).length, 2)
    assert.ok(store.status().lastBackup === undefined)

    // 任意一次写盘：写前把原始文件（4 条，含脏记录）另存，避免永久丢失。
    await store.update(state => ({ ...state, connections: [...state.connections, rawRecord(3)] }))
    const backups = readdirSync(dir).filter(name => name.includes('.dropped-'))
    assert.equal(backups.length, 1)
    const archived = JSON.parse(readFileSync(join(dir, backups[0]), 'utf8'))
    assert.equal(archived.connections.length, 4, '留档应包含被跳过的原始记录')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 3)
    assert.equal(store.status().droppedRecords, undefined, '写盘成功后丢弃计数清零')

    const service = createConnectionsService({ store, pool: fakePool() })
    assert.equal(service.stateView().droppedRecords, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P2-32：历史脱敏 17 条样本（Mongo JSON 键、连接串 userinfo、注释裸值）', () => {
  const samples = [
    ['sql', "ALTER USER 'app'@'%' IDENTIFIED BY 'p@ss-1'"],
    ['sql', "SET PASSWORD FOR 'app'@'%' = 'p@ss-2'"],
    ['sql', "CREATE USER u IDENTIFIED WITH mysql_native_password AS '*ABCDEF'"],
    ['sql', "ALTER ROLE app WITH ENCRYPTED PASSWORD 'pg-pass'"],
    ['sql', "GRANT ALL ON *.* TO 'u'@'%' IDENTIFIED BY PASSWORD '*HASH'"],
    ['sql', '-- host=db password=hunter2\nSELECT 1'],
    ['sql', '/* password: hunter2 */ SELECT 1'],
    ['sql', "SELECT 'mysql://root:hunter2@db.example.com/app'"],
    ['sql', "SELECT 'postgres://app:hunter2@db:5432/x'"],
    ['sql', "SELECT 'mongodb+srv://app:hunter2@cluster.example/db'"],
    ['redis-command', 'AUTH hunter2'],
    ['redis-command', 'HELLO 3 AUTH default hunter2'],
    ['redis-command', 'CONFIG SET requirepass hunter2'],
    ['redis-command', 'ACL SETUSER app >hunter2 ~* +@all'],
    ['mongo', 'db.createUser({ user: "app", pwd: "hunter2", roles: [] })'],
    ['mongo', 'db.changeUserPassword("app", "hunter2")'],
    ['mongo', '{"updateUser":"app","pwd":"hunter2"}'],
  ]
  assert.equal(samples.length, 17)
  const secrets = ['hunter2', 'p@ss-1', 'p@ss-2', 'pg-pass']
  for (const [kind, text] of samples) {
    const redacted = redactHistoryText(text, kind)
    for (const secret of secrets) {
      assert.equal(redacted.includes(secret), false, `[${kind}] 泄漏了 ${secret}: ${redacted}`)
    }
    // 幂等：重复脱敏不会再把 `***` 改坏。
    assert.equal(redactHistoryText(redacted, kind), redacted, `[${kind}] 脱敏必须幂等`)
  }
  // 键名 / 用户名 / 主机保留，只有值被替换。
  assert.equal(
    redactHistoryText('{"updateUser":"app","pwd":"hunter2"}', 'mongo'),
    '{"updateUser":"app","pwd":"***"}',
  )
  assert.equal(
    redactHistoryText("SELECT 'mysql://root:hunter2@db.example.com/app'", 'sql'),
    "SELECT 'mysql://root:***@db.example.com/app'",
  )
  assert.equal(
    redactHistoryText('db.createUser({ user: "app", pwd: "hunter2", roles: [] })', 'mongo'),
    'db.createUser({ user: "app", pwd: "***", roles: [] })',
  )
  // 用户名保留，只遮蔽密码参数。
  assert.equal(
    redactHistoryText('db.changeUserPassword("app", "hunter2")', 'mongo'),
    'db.changeUserPassword("app", "***")',
  )
  assert.equal(redactHistoryText('db.auth("app", "hunter2")', 'mongo'), 'db.auth("app", "***")')
  // 不含凭据的语句不被误伤。
  for (const normal of [
    'SELECT * FROM t',
    'SELECT password FROM users',
    "INSERT INTO users (password, name) VALUES ('x', 'y')",
    'ALTER TABLE users ADD COLUMN password VARCHAR(20)',
  ]) {
    assert.equal(redactHistoryText(normal, 'sql'), normal)
  }
})

test('P2-33：历史截断带显式标记与 truncated 字段（写盘与重载都保留）', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    assert.deepEqual(truncateHistoryText('SELECT 1'), { text: 'SELECT 1', truncated: false })
    const history = createHistoryStore({ file })
    await history.load()

    const long = `SELECT '${'a'.repeat(LIMITS.historyTextChars + 100)}';`
    await history.add(historyEntry(long))
    const [entry] = history.list()
    assert.equal(entry.truncated, true)
    assert.ok(entry.text.endsWith(HISTORY_TRUNCATION_MARKER))
    assert.ok(entry.text.length <= LIMITS.historyTextChars)
    assert.ok(entry.text.startsWith("SELECT 'aaaa"))

    await history.flush()
    const persisted = JSON.parse(readFileSync(file, 'utf8')).entries[0]
    assert.equal(persisted.truncated, true)
    assert.ok(persisted.text.endsWith(HISTORY_TRUNCATION_MARKER))

    // 重新加载后仍然带标记（sanitize 不能把证据洗掉）。
    const reloaded = createHistoryStore({ file })
    await reloaded.load()
    assert.equal(reloaded.list()[0].truncated, true)
    assert.ok(reloaded.list()[0].text.endsWith(HISTORY_TRUNCATION_MARKER))
    history.dispose()
    reloaded.dispose()

    // 短文本不带标记。
    const shortFile = join(dir, 'short.json')
    const short = createHistoryStore({ file: shortFile })
    await short.load()
    await short.add(historyEntry('SELECT 1'))
    assert.equal(short.list()[0].truncated, undefined)
    short.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E-11：flushSync 在去抖窗口内同步落盘，dispose 后不会重复写', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    const history = createHistoryStore({ file })
    await history.load()
    await history.add(historyEntry('SELECT 1'))
    // 去抖窗口内文件还不存在（宿主此刻退出就会丢最后一批）。
    assert.equal(existsSync(file), false)
    history.flushSync()
    assert.equal(existsSync(file), true)
    const written = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(written.entries.length, 1)
    assert.equal(written.revision, 1)
    history.dispose()
    await new Promise(resolve => setTimeout(resolve, HISTORY_WRITE_DEBOUNCE_MS + 100))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-8（history）：两个实例并发写历史，冲突后合并而不是覆盖对方条目', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    const messages = []
    const first = createHistoryStore({ file })
    const second = createHistoryStore({ file, onError: message => messages.push(message) })
    await first.load()
    await second.load()

    await first.add(historyEntry('SELECT A'))
    await first.flush()

    await second.add(historyEntry('SELECT B'))
    // 第一次 flush 撞上磁盘 revision 1：报冲突、拉取磁盘条目合并，不覆盖。
    await second.flush()
    assert.ok(messages.some(message => message.includes('写入失败')))
    assert.equal(second.size(), 2)
    // 重试后两个实例的条目都在磁盘上。
    await second.flush()
    const texts = JSON.parse(readFileSync(file, 'utf8')).entries.map(entry => entry.text).sort()
    assert.deepEqual(texts, ['SELECT A', 'SELECT B'])
    first.dispose()
    second.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('E-13：SQLite 指向已存在文件时视图标记 externalFile 并记日志', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const existing = join(dir, 'existing.db')
    writeFileSync(existing, '')
    const warnings = []
    const store = makeStore(file)
    await store.load()
    const service = createConnectionsService({
      store,
      pool: fakePool(),
      onWarn: message => warnings.push(message),
    })

    const external = await service.create({ name: 'existing', type: 'sqlite', host: existing })
    assert.equal(external.ok, true)
    assert.equal(external.connection.externalFile, true)
    assert.ok(warnings.some(message => message.includes('existing.db') && message.includes('SQLite')))

    const missing = await service.create({ name: 'missing', type: 'sqlite', host: join(dir, 'missing.db') })
    assert.equal(missing.ok, true)
    assert.equal(missing.connection.externalFile, undefined)
    // 只在保存时对已存在文件告警；新库路径不产生这条日志。
    assert.equal(warnings.filter(message => message.includes('missing.db')).length, 0)

    const view = service.stateView()
    assert.equal(view.revision, 2)
    assert.equal(view.connections.find(connection => connection.name === 'existing').externalFile, true)
    assert.equal(view.connections.find(connection => connection.name === 'missing').externalFile, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
