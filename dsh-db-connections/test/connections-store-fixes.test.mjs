/**
 * 连接服务 / 存储 / 历史 / SQLite 建库的回归用例。
 *
 * 覆盖审核报告的 P1-20（改 endpoint 清密码）、P1-21（URL query 脱敏）、
 * P1-22（历史脱敏与删除连接清历史）、P1-24（SQLite 建库权限与敏感路径）、
 * P3（历史去抖写盘、store 并发 load / 损坏留档 / 超限截断、update 丢失更新）。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { STATE_VERSION, createJsonStore } from '../src/host/store.ts'
import {
  createConnectionsService,
  emptyConnections,
  sanitizeConnections,
} from '../src/host/connections.ts'
import { createHistoryId, createHistoryStore, redactHistoryText } from '../src/host/history.ts'
import { HISTORY_WRITE_DEBOUNCE_MS } from '../src/host/limits.ts'
import { maskUrl, normalizeCreateInput, normalizeStored, toView, urlHasPassword } from '../src/host/model.ts'
import { createSqliteFile } from '../src/host/sqlite-create.ts'

/** 独立临时目录（按约定放 /private/tmp）。 */
function workspace() {
  return mkdtempSync(join('/private/tmp', 'dsh-db-fix-'))
}

/** 连接池假实现：只记录 invalidate，不建真实驱动。 */
function fakePool() {
  const invalidated = []
  return {
    invalidated,
    run: async (_record, task) => task({ test: async () => ({ serverVersion: 'fake', latencyMs: 1 }) }),
    invalidate: async id => { invalidated.push(id) },
    start: () => {},
    dispose: async () => {},
    size: () => 0,
  }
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

/** 组装真实 store + 连接服务；history 可选。 */
async function makeService(dir, history) {
  const store = createJsonStore({
    file: join(dir, 'connections.json'),
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
  })
  await store.load()
  const pool = fakePool()
  const service = createConnectionsService({
    store,
    pool,
    ...(history === undefined ? {} : { history }),
  })
  return { store, pool, service }
}

/** 一条历史记录。 */
function historyEntry(connectionId, text, kind = 'sql') {
  return {
    id: createHistoryId(),
    connectionId,
    connectionName: 'x',
    kind,
    text,
    startedAt: new Date().toISOString(),
    durationMs: 1,
    rowCount: 0,
    ok: true,
  }
}

/** 等待去抖计时器触发（多留 100ms 余量）。 */
function wait(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

test('P1-20：host / url / type 变化清空旧密码，显式新密码保留', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    const created = await service.create({ name: 'mysql', type: 'mysql', host: 'old.example', password: 'old-secret' })
    assert.equal(created.ok, true)
    assert.equal(created.connection.hasPassword, true)
    const id = created.connection.id

    // 只改名字：密码保留。
    const renamed = await service.update(id, { name: 'renamed' })
    assert.equal(renamed.ok, true)
    assert.equal(renamed.passwordCleared, undefined)
    assert.equal(service.records()[0].password, 'old-secret')

    // 换 host：清空旧密码，并在响应里标记。
    const moved = await service.update(id, { host: 'new.example' })
    assert.equal(moved.ok, true)
    assert.equal(moved.passwordCleared, true)
    assert.equal(moved.connection.hasPassword, false)
    assert.equal(service.records()[0].password, undefined)

    // 同一请求显式带上新密码：以新密码为准，不再标记清除。
    const changed = await service.update(id, { host: 'third.example', password: 'new-secret' })
    assert.equal(changed.ok, true)
    assert.equal(changed.passwordCleared, undefined)
    assert.equal(service.records()[0].password, 'new-secret')

    // 换 url：同样清空字段里的旧密码。
    const urlMoved = await service.update(id, { url: 'mysql://u@third.example:3306/db' })
    assert.equal(urlMoved.ok, true)
    assert.equal(urlMoved.passwordCleared, true)
    assert.equal(service.records()[0].password, undefined)

    // 换 type：旧密码不能带到新类型 / 新 endpoint。
    const typed = await service.create({ name: 'type-change', type: 'mysql', host: 'type.example', password: 'type-secret' })
    assert.equal(typed.ok, true)
    const typedId = typed.connection.id
    const typeChanged = await service.update(typedId, { type: 'postgres' })
    assert.equal(typeChanged.ok, true)
    assert.equal(typeChanged.passwordCleared, true)
    assert.equal(service.records().find(record => record.id === typedId).password, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-21：URL 敏感 query 参数脱敏，hasPassword 识别 URL 凭据', () => {
  assert.equal(
    maskUrl('postgres://db/app?password=s3cret&sslmode=require'),
    'postgres://db/app?password=***&sslmode=require',
  )
  assert.equal(
    maskUrl('redis://user:p%40ss@cache:6379/0?auth=tok&token=a&schema=app'),
    'redis://***:***@cache:6379/0?auth=***&token=***&schema=app',
  )
  assert.equal(
    maskUrl('mysql://user@host/db?tlsCertificateKeyFilePassword=zzz&PASSWORD=yyy&pass=&SSLMODE=prefer'),
    'mysql://***:***@host/db?tlsCertificateKeyFilePassword=***&PASSWORD=***&pass=&SSLMODE=prefer',
  )
  assert.equal(
    maskUrl('mysql://user:pass@host/db?client_secret=abc&access_token=def&authSource=admin'),
    'mysql://***:***@host/db?client_secret=***&access_token=***&authSource=admin',
  )

  assert.equal(urlHasPassword('postgres://db/app?password=s3cret'), true)
  assert.equal(urlHasPassword('mysql://user:pass@host/db'), true)
  assert.equal(urlHasPassword('mysql://user@host/db'), false)
  assert.equal(urlHasPassword('mysql://host/db?password='), false)

  const record = {
    id: 'c_abcdefghij',
    name: 'url-cred',
    type: 'postgres',
    url: 'postgres://db/app?password=s3cret',
    allowWrites: false,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  }
  const view = toView(record)
  assert.equal(view.hasPassword, true)
  assert.ok(view.url.includes('password=***'))
  assert.equal(JSON.stringify(view).includes('s3cret'), false)
})

test('P1-10 补充：缺省 sslMode 从 URL query 推断，显式字段优先', () => {
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'postgres', url: 'postgres://u:p@h/db?sslmode=disable' }).sslMode,
    'disable',
  )
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'postgres', url: 'postgres://u:p@h/db?sslmode=require' }).sslMode,
    'require',
  )
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'postgres', url: 'postgres://u:p@h/db?sslmode=verify-full' }).sslMode,
    'verify-full',
  )
  // 复用驱动侧 sslModeFromQuery 的既有语义：verify-ca 收紧为 verify-full（带主机名校验）。
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'postgres', url: 'postgres://u:p@h/db?sslmode=verify-ca' }).sslMode,
    'verify-full',
  )
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'mysql', url: 'mysql://u:p@h/db?tls=false' }).sslMode,
    'disable',
  )
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'mongodb', url: 'mongodb://h/db?ssl=false' }).sslMode,
    'disable',
  )
  assert.equal(
    normalizeCreateInput({ name: 'a', type: 'redis', url: 'redis://h:6379/0?tls=true' }).sslMode,
    'require',
  )
  // 显式字段覆盖 URL。
  assert.equal(
    normalizeCreateInput({
      name: 'a',
      type: 'postgres',
      url: 'postgres://u:p@h/db?sslmode=disable',
      sslMode: 'require',
    }).sslMode,
    'require',
  )
  // 没有 URL 参数时才落默认 prefer。
  assert.equal(normalizeCreateInput({ name: 'a', type: 'postgres', host: 'h' }).sslMode, 'prefer')
  // 无法识别的 sslmode 取值必须报错：静默回落 prefer 会把「要求校验证书」降级成「不校验」（P2-5）。
  assert.throws(
    () => normalizeCreateInput({ name: 'a', type: 'postgres', url: 'postgres://h/db?sslmode=bogus' }),
    error => error.code === 'INVALID_INPUT' && error.field === 'url',
  )

  // 旧记录迁移走同一套推断：没有 sslMode 字段时看 URL。
  assert.equal(
    normalizeStored({ id: 'c_abcdefghij', name: 'old', type: 'postgres', url: 'postgres://h/db?sslmode=disable' }).sslMode,
    'disable',
  )
  assert.equal(
    normalizeStored({ id: 'c_abcdefghij', name: 'old', type: 'mysql', host: 'h' }).sslMode,
    'prefer',
  )
  assert.equal(
    normalizeStored({
      id: 'c_abcdefghij',
      name: 'old',
      type: 'postgres',
      url: 'postgres://h/db?sslmode=disable',
      sslMode: 'require',
    }).sslMode,
    'require',
  )
})

test('P1-22：历史写入前脱敏敏感字面量', async () => {
  assert.equal(redactHistoryText("CREATE USER 'u' IDENTIFIED BY 'p\\'ass'", 'sql'), "CREATE USER 'u' IDENTIFIED BY '***'")
  assert.equal(redactHistoryText("GRANT ALL ON *.* TO 'u' IDENTIFIED BY PASSWORD 'hash'", 'sql').includes('hash'), false)
  assert.equal(redactHistoryText("SET PASSWORD FOR 'u'@'h' = 'secret'", 'sql'), "SET PASSWORD FOR 'u'@'h' = '***'")
  assert.equal(redactHistoryText("ALTER USER u WITH PASSWORD 'pgpass'", 'sql'), "ALTER USER u WITH PASSWORD '***'")
  assert.equal(redactHistoryText("SET PASSWORD = PASSWORD('funcpass')", 'sql').includes('funcpass'), false)
  assert.equal(redactHistoryText('AUTH superSecret', 'redis-command'), 'AUTH ***')
  assert.equal(redactHistoryText('AUTH alice p4ss', 'redis-command'), 'AUTH ***')
  assert.equal(redactHistoryText('HELLO 3 AUTH alice p4ss', 'redis-command'), 'HELLO 3 AUTH ***')
  assert.equal(redactHistoryText('CONFIG SET requirepass newpass', 'redis-command'), 'CONFIG SET requirepass ***')
  assert.equal(redactHistoryText('CONFIG SET masterauth oldpass', 'redis-command'), 'CONFIG SET masterauth ***')
  assert.equal(redactHistoryText('ACL SETUSER bob on >bobpass ~* +get', 'redis-command').includes('bobpass'), false)

  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    const history = createHistoryStore({ file })
    await history.load()
    await history.add(historyEntry('c_abcdefghij', 'AUTH top-secret', 'redis-command'))
    await history.add(historyEntry('c_abcdefghij', "CREATE USER 'u' IDENTIFIED BY 'sql-secret'", 'sql'))
    await history.flush()

    const listed = history.list()
    assert.equal(listed.length, 2)
    assert.equal(JSON.stringify(listed).includes('top-secret'), false)
    assert.equal(JSON.stringify(listed).includes('sql-secret'), false)
    const disk = readFileSync(file, 'utf8')
    assert.equal(disk.includes('top-secret'), false)
    assert.equal(disk.includes('sql-secret'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-22 加固：注释分隔 / E\'\' / WITH…AS / ACL 引号等绕过不再泄漏', () => {
  // 注释 / 换行分隔符：保留分隔符原文，只替换敏感值。
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED /*c*/ BY 's3cret'", 'sql'),
    "CREATE USER u IDENTIFIED /*c*/ BY '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED\n/* 多行\n注释 */\nBY 's3cret'", 'sql'),
    "CREATE USER u IDENTIFIED\n/* 多行\n注释 */\nBY '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED -- 行注释\n BY 's3cret'", 'sql'),
    "CREATE USER u IDENTIFIED -- 行注释\n BY '***'",
  )
  // MySQL 的 `#` 行注释（方言无关的宽松匹配）。
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED # note\n BY 'hash-secret'", 'sql'),
    "CREATE USER u IDENTIFIED # note\n BY '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED /*c*/ # note\n BY 'hash-secret'", 'sql'),
    "CREATE USER u IDENTIFIED /*c*/ # note\n BY '***'",
  )
  assert.equal(
    redactHistoryText("ALTER ROLE r PASSWORD # c\n E'pgsecret'", 'sql'),
    "ALTER ROLE r PASSWORD # c\n '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED /*c*/ BY E'pgsecret'", 'sql'),
    "CREATE USER u IDENTIFIED /*c*/ BY '***'",
  )
  assert.equal(
    redactHistoryText('CREATE USER u IDENTIFIED /*c*/ BY "dquotepass"', 'sql'),
    "CREATE USER u IDENTIFIED /*c*/ BY '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED BY 'pa''ss'", 'sql'),
    "CREATE USER u IDENTIFIED BY '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED BY 'pa\\'ss'", 'sql'),
    "CREATE USER u IDENTIFIED BY '***'",
  )

  // MySQL 8：IDENTIFIED WITH <method> AS '<hash>'（含注释分隔）。
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED WITH caching_sha2_password AS 'mhash'", 'sql'),
    "CREATE USER u IDENTIFIED WITH caching_sha2_password AS '***'",
  )
  assert.equal(
    redactHistoryText(
      "CREATE USER u IDENTIFIED /*a*/ WITH /*b*/ caching_sha2_password /*c*/ AS /*d*/ 'mhash'",
      'sql',
    ),
    "CREATE USER u IDENTIFIED /*a*/ WITH /*b*/ caching_sha2_password /*c*/ AS /*d*/ '***'",
  )
  assert.equal(
    redactHistoryText("CREATE USER u IDENTIFIED WITH mysql_native_password AS 0x1234", 'sql'),
    "CREATE USER u IDENTIFIED WITH mysql_native_password AS '***'",
  )
  assert.equal(
    redactHistoryText('CREATE USER u IDENTIFIED WITH caching_sha2_password AS "dquotehash"', 'sql'),
    "CREATE USER u IDENTIFIED WITH caching_sha2_password AS '***'",
  )

  // GRANT 的 IDENTIFIED BY PASSWORD / E'' 值。
  assert.equal(
    redactHistoryText("GRANT ALL ON *.* TO 'u' IDENTIFIED BY PASSWORD /*c*/ 'hash'", 'sql'),
    "GRANT ALL ON *.* TO 'u' IDENTIFIED BY PASSWORD /*c*/ '***'",
  )

  // PASSWORD E'...' / ALTER ROLE / ALTER USER。
  assert.equal(redactHistoryText("PASSWORD E'bare'", 'sql'), "PASSWORD '***'")
  assert.equal(redactHistoryText("PASSWORD /*c*/ E'bare'", 'sql'), "PASSWORD /*c*/ '***'")
  assert.equal(
    redactHistoryText("ALTER ROLE app PASSWORD E'pgsecret'", 'sql'),
    "ALTER ROLE app PASSWORD '***'",
  )
  assert.equal(
    redactHistoryText("ALTER USER u PASSWORD 'pgpass'", 'sql'),
    "ALTER USER u PASSWORD '***'",
  )

  // SET PASSWORD = '...'（含注释、FOR 用户名）。
  assert.equal(redactHistoryText("SET PASSWORD = 'setsecret'", 'sql'), "SET PASSWORD = '***'")
  assert.equal(
    redactHistoryText("SET PASSWORD /*c*/ = /*c*/ 'setsecret'", 'sql'),
    "SET PASSWORD /*c*/ = /*c*/ '***'",
  )
  assert.equal(
    redactHistoryText("SET PASSWORD FOR 'u'@'h' = 'forsecret'", 'sql'),
    "SET PASSWORD FOR 'u'@'h' = '***'",
  )
  assert.equal(
    redactHistoryText("SET PASSWORD FOR /*c*/ 'u'@'h' /*c*/ = /*c*/ E'forsecret'", 'sql'),
    "SET PASSWORD FOR /*c*/ 'u'@'h' /*c*/ = /*c*/ '***'",
  )
  assert.equal(
    redactHistoryText("SET PASSWORD = PASSWORD('funcsecret')", 'sql'),
    "SET PASSWORD = '***'",
  )

  // 正常 SQL 不应被误伤。
  for (const normal of [
    'SELECT * FROM t',
    'CREATE USER u',
    "INSERT INTO passwords VALUES ('x')",
    'SELECT password FROM users',
    'ALTER TABLE users ADD COLUMN password VARCHAR(20)',
    "INSERT INTO users (password, name) VALUES ('x', 'y')",
    "SELECT 'a#b' FROM t",
    "INSERT INTO passwords VALUES ('a#b')",
    "SELECT * FROM t WHERE note = 'a#b'",
  ]) {
    assert.equal(redactHistoryText(normal, 'sql'), normal)
  }

  // Redis：ACL SETUSER 引号密码 / requirepass / masterauth / AUTH 注释分隔。
  assert.equal(redactHistoryText('ACL SETUSER u ">quotedpass"', 'redis-command'), 'ACL SETUSER u ***')
  assert.equal(
    redactHistoryText('ACL SETUSER u on >plainpass ~* +get', 'redis-command'),
    'ACL SETUSER u on *** ~* +get',
  )
  assert.equal(redactHistoryText('ACL SETUSER u #hashvalue', 'redis-command'), 'ACL SETUSER u ***')
  assert.equal(
    redactHistoryText('ACL SETUSER u ">pass with space" on', 'redis-command'),
    'ACL SETUSER u *** on',
  )
  assert.equal(
    redactHistoryText('CONFIG SET requirepass newpass', 'redis-command'),
    'CONFIG SET requirepass ***',
  )
  assert.equal(
    redactHistoryText('CONFIG SET masterauth "quoted pass"', 'redis-command'),
    'CONFIG SET masterauth ***',
  )
  assert.equal(
    redactHistoryText('CONFIG SET /*c*/ requirepass /*c*/ newpass', 'redis-command'),
    'CONFIG SET /*c*/ requirepass /*c*/ ***',
  )
  assert.equal(
    redactHistoryText('AUTH /*c*/ alice p4ss', 'redis-command'),
    'AUTH /*c*/ ***',
  )
  assert.equal(
    redactHistoryText('AUTH # c\n u p', 'redis-command'),
    'AUTH # c\n ***',
  )
  assert.equal(
    redactHistoryText('HELLO 3 AUTH /*c*/ alice p4ss', 'redis-command'),
    'HELLO 3 AUTH /*c*/ ***',
  )
  assert.equal(
    redactHistoryText('CONFIG SET requirepass # c\n newpass', 'redis-command'),
    'CONFIG SET requirepass # c\n ***',
  )
  assert.equal(redactHistoryText('GET key', 'redis-command'), 'GET key')
  assert.equal(redactHistoryText('GET key#frag', 'redis-command'), 'GET key#frag')
  assert.equal(
    redactHistoryText('ACL SETUSER u resetpass on nopass', 'redis-command'),
    'ACL SETUSER u resetpass on nopass',
  )
})

test('P1-22：删除连接同时清掉该连接的历史', async () => {
  const dir = workspace()
  try {
    const history = createHistoryStore({ file: join(dir, 'history.json') })
    await history.load()
    const { service } = await makeService(dir, history)
    const created = await service.create({ name: 'gone', type: 'mysql', host: 'h' })
    assert.equal(created.ok, true)
    const id = created.connection.id
    await history.add(historyEntry(id, 'SELECT 1'))
    await history.add(historyEntry('c_keepkeepke', 'SELECT 2'))
    await history.flush()
    assert.equal(history.size(), 2)

    const removed = await service.remove(id, 'gone')
    assert.equal(removed.ok, true)
    assert.deepEqual(history.list({ connectionId: id }), [])
    assert.equal(history.size(), 1)
    assert.equal(history.list()[0].connectionId, 'c_keepkeepke')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-22：旧版明文历史在 load 时脱敏并安排洗盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      entries: [historyEntry('c_abcdefghij', 'AUTH legacy-secret', 'redis-command')],
    }))
    const history = createHistoryStore({ file })
    await history.load()
    assert.equal(JSON.stringify(history.list()).includes('legacy-secret'), false)
    await history.flush()
    assert.equal(readFileSync(file, 'utf8').includes('legacy-secret'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3：历史去抖批量写盘并保留 500 条上限', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'history.json')
    const history = createHistoryStore({ file })
    await history.load()

    await history.add(historyEntry('c_abcdefghij', 'SELECT 1'))
    // 去抖窗口内只安排写盘，不阻塞 add。
    assert.equal(existsSync(file), false)
    await wait(HISTORY_WRITE_DEBOUNCE_MS + 100)
    assert.equal(existsSync(file), true)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).entries.length, 1)

    for (let index = 0; index < 505; index += 1) {
      await history.add(historyEntry('c_abcdefghij', `SELECT ${index}`))
    }
    assert.equal(history.size(), 500)
    assert.equal(history.list({ limit: 500 }).length, 500)
    await history.flush()
    const persisted = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(persisted.entries.length, 500)
    // 最新的在前，最旧的被丢弃。
    assert.equal(persisted.entries[0].text, 'SELECT 504')
    assert.equal(persisted.entries.some(entry => entry.text === 'SELECT 0'), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3：store.load 并发去重，不会读到空状态', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const seed = createJsonStore({
      file,
      version: STATE_VERSION,
      empty: emptyConnections,
      sanitize: sanitizeConnections,
    })
    await seed.load()
    await seed.update(state => ({ ...state, connections: [rawRecord(1)] }))

    let sanitizeCalls = 0
    const store = createJsonStore({
      file,
      version: STATE_VERSION,
      empty: emptyConnections,
      sanitize: (value, report) => {
        sanitizeCalls += 1
        return sanitizeConnections(value, report)
      },
    })
    const snapshots = await Promise.all([store.load(), store.load(), store.load()])
    assert.equal(sanitizeCalls, 1)
    for (const snapshot of snapshots) assert.equal(snapshot.connections.length, 1)
    assert.equal(store.snapshot().connections.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3：损坏留档名唯一且 0600', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const messages = []
    for (let round = 0; round < 2; round += 1) {
      writeFileSync(file, '{ not json')
      const store = createJsonStore({
        file,
        version: STATE_VERSION,
        empty: emptyConnections,
        sanitize: sanitizeConnections,
        onError: message => messages.push(message),
      })
      await store.load()
      assert.equal(store.snapshot().connections.length, 0)
    }
    const backups = readdirSync(dir).filter(name => name.includes('.corrupt-'))
    assert.equal(backups.length, 2)
    assert.equal(new Set(backups).size, 2)
    for (const backup of backups) {
      assert.equal(statSync(join(dir, backup)).mode & 0o777, 0o600)
    }
    assert.ok(messages.some(message => message.includes('留档')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3：超过 200 条连接截断启动而不是留档', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const records = Array.from({ length: 201 }, (_unused, index) => rawRecord(index))
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: records,
    }))
    const messages = []
    const store = createJsonStore({
      file,
      version: STATE_VERSION,
      empty: emptyConnections,
      sanitize: sanitizeConnections,
      onError: message => messages.push(message),
    })
    await store.load()
    assert.equal(store.snapshot().connections.length, 200)
    assert.equal(readdirSync(dir).some(name => name.includes('.corrupt-')), false)
    assert.ok(messages.some(message => message.includes('超过上限') && message.includes('截断')))
    // 原文件保留未改动。
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 201)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P3：并发 update 不丢更新', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    const created = await service.create({ name: 'concurrent', type: 'mysql', host: 'h' })
    assert.equal(created.ok, true)
    const id = created.connection.id

    const [first, second] = await Promise.all([
      service.update(id, { notes: 'from-update-a' }),
      service.update(id, { name: 'renamed-by-b' }),
    ])
    assert.equal(first.ok, true)
    assert.equal(second.ok, true)
    const final = await service.get(id)
    assert.equal(final.ok, true)
    assert.equal(final.connection.name, 'renamed-by-b')
    assert.equal(final.connection.notes, 'from-update-a')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-24：SQLite 建库 0600、拒绝覆盖与敏感路径', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'new.db')
    const created = await createSqliteFile(file, true)
    assert.equal(created.ok, true)
    assert.equal(statSync(file).mode & 0o777, 0o600)

    const again = await createSqliteFile(file, true)
    assert.equal(again.ok, false)
    assert.equal(again.error.code, 'INVALID_INPUT')
    assert.ok(again.error.message.includes('已存在'))

    const missingConfirm = await createSqliteFile(join(dir, 'nope.db'), false)
    assert.equal(missingConfirm.ok, false)
    assert.equal(missingConfirm.error.code, 'CONFIRM_MISMATCH')

    const forbidden = [
      join(homedir(), '.ssh', 'dsh-test.db'),
      join(homedir(), '.aws', 'dsh-test.db'),
      join(homedir(), '.dsh', 'dsh-test.db'),
      '/etc/dsh-test.db',
      '/usr/dsh-test.db',
      '/System/dsh-test.db',
      '/bin/dsh-test.db',
      '/sbin/dsh-test.db',
    ]
    for (const path of forbidden) {
      const result = await createSqliteFile(path, true)
      assert.equal(result.ok, false, path)
      assert.equal(result.error.code, 'INVALID_INPUT', path)
      assert.ok(result.error.message.includes('敏感目录'), path)
      assert.equal(existsSync(path), false, path)
    }

    // 符号链接指向敏感目录：按真实路径拒绝。
    const realSensitive = join(homedir(), '.ssh')
    if (existsSync(realSensitive)) {
      const link = join(dir, 'ssh-link')
      symlinkSync(realSensitive, link)
      const viaLink = await createSqliteFile(join(link, 'dsh-test.db'), true)
      assert.equal(viaLink.ok, false)
      assert.equal(viaLink.error.code, 'INVALID_INPUT')
      assert.ok(viaLink.error.message.includes('敏感目录'))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
