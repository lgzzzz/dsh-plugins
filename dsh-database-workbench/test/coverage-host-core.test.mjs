/**
 * 连接模型 / 连接服务 / 持久化存储的边界补齐。
 *
 * 目标模块：src/host/model.ts、src/host/connections.ts、src/host/store.ts。
 * 只补既有用例没走到的错误分支与边界值：
 *   - 模型：名称 / 可选文本 / 端口 / sslMode / database / 密码 / 颜色 / 布尔 /
 *     SQLite 禁用字段 / host 与 url 互斥 / patch 规范化 / 裸凭据 URL 脱敏 /
 *     非法百分号编码的 query 键 / 副本名裁剪与 999 次重名耗尽；
 *   - 连接服务：types / list / get 的入参校验、超出 200 条上限的 create 与 duplicate、
 *     复制名称参数、test 的 profile 分支与驱动失败、删除时内层名称二次不一致；
 *   - 存储：注入 fs 的 chmod / fsync / rename 失败降级、rename 前后并发冲突、
 *     留档失败、非法结构留档、丢弃留档写失败、updateSync 正常写与冲突侧车、
 *     目标为目录时清理临时文件。
 *
 * 临时目录统一 mkdtempSync 到 /private/tmp，finally 中清理。
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import * as fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { LIMITS } from '../src/protocol.ts'
import {
  createJsonStore,
  STATE_VERSION,
} from '../src/host/store.ts'
import {
  createConnectionsService,
  emptyConnections,
  isOk,
  isSupportedDbType,
  sanitizeConnections,
} from '../src/host/connections.ts'
import {
  maskUrl,
  normalizeCreateInput,
  normalizePatchInput,
  normalizeStored,
  resolveSqlitePath,
  toView,
  uniqueCopyName,
  urlHasPassword,
} from '../src/host/model.ts'
import { DbError } from '../src/host/errors.ts'

/** 独立临时目录（按共享约定放 /private/tmp）。 */
function workspace() {
  return mkdtempSync(join('/private/tmp', 'dsh-db-cov-host-core-'))
}

/** 断言抛出的 DbError 错误码 / 字段 / 消息片段。 */
function throwsDb(fn, code, messagePart) {
  assert.throws(fn, error => {
    if (!(error instanceof DbError) || error.code !== code) return false
    return messagePart === undefined || error.message.includes(messagePart)
  })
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

/** 构造连接文件 store（可注入 fs / onError）。 */
function makeStore(file, extra = {}) {
  return createJsonStore({
    file,
    version: STATE_VERSION,
    empty: emptyConnections,
    sanitize: sanitizeConnections,
    ...extra,
  })
}

/** 默认走真实 fs、可按操作覆盖的 fs stub。 */
function fspStub(overrides = {}) {
  return {
    readFile: path => fsp.readFile(path, 'utf8'),
    writeFile: (path, text, mode) => fsp.writeFile(path, text, { mode }),
    open: async (path, flags) => {
      const handle = await fsp.open(path, flags)
      return { sync: () => handle.sync(), close: () => handle.close() }
    },
    rename: (from, to) => fsp.rename(from, to),
    chmod: (path, mode) => fsp.chmod(path, mode),
    mkdir: (path, mode) => fsp.mkdir(path, { recursive: true, mode }),
    remove: path => fsp.rm(path, { force: true }),
    ...overrides,
  }
}

/** 连接池假实现：只记录 invalidate，不建真实驱动。 */
function fakePool(overrides = {}) {
  const invalidated = []
  return {
    invalidated,
    run: async (_record, task) => task({ test: async () => ({ serverVersion: 'fake', latencyMs: 1 }) }),
    invalidate: async id => { invalidated.push(id) },
    start: () => {},
    dispose: async () => {},
    size: () => 0,
    ...overrides,
  }
}

/** 真实 store + 连接服务（pool 可注入）。 */
async function makeService(dir, pool = fakePool()) {
  const store = makeStore(join(dir, 'connections.json'))
  await store.load()
  const service = createConnectionsService({ store, pool })
  return { store, pool, service }
}

// ---------------------------------------------------------------------------
// 模型：基础字段校验
// ---------------------------------------------------------------------------

test('模型：连接名类型 / 空白 / 超长 / 控制字符边界', () => {
  // 1 字符与 80 字符合法，首尾空白被 trim。
  assert.equal(normalizeCreateInput({ name: 'x', type: 'mysql', host: 'h' }).name, 'x')
  assert.equal(
    normalizeCreateInput({ name: `  ${'a'.repeat(80)}  `, type: 'mysql', host: 'h' }).name.length,
    80,
  )
  // 非字符串。
  throwsDb(() => normalizeCreateInput({ name: 42, type: 'mysql', host: 'h' }), 'INVALID_INPUT', '连接名')
  // 全空白。
  throwsDb(() => normalizeCreateInput({ name: '   ', type: 'mysql', host: 'h' }), 'INVALID_INPUT', '连接名不能为空')
  // 81 字符。
  throwsDb(
    () => normalizeCreateInput({ name: 'a'.repeat(81), type: 'mysql', host: 'h' }),
    'INVALID_INPUT',
    '不能超过 80',
  )
  // 控制字符（含 DEL）。
  throwsDb(
    () => normalizeCreateInput({ name: 'bad\tname', type: 'mysql', host: 'h' }),
    'INVALID_INPUT',
    '控制字符',
  )
  throwsDb(
    () => normalizeCreateInput({ name: `bad${String.fromCharCode(0x7f)}name`, type: 'mysql', host: 'h' }),
    'INVALID_INPUT',
    '控制字符',
  )
})

test('模型：可选文本字段非字符串与超长报错', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  throwsDb(() => normalizeCreateInput({ ...base, host: 123 }), 'INVALID_INPUT', '主机必须是字符串')
  throwsDb(() => normalizeCreateInput({ ...base, host: 'a'.repeat(256) }), 'INVALID_INPUT', '主机不能超过 255')
  throwsDb(() => normalizeCreateInput({ ...base, username: [] }), 'INVALID_INPUT', '用户名必须是字符串')
  throwsDb(
    () => normalizeCreateInput({ ...base, username: 'u'.repeat(129) }),
    'INVALID_INPUT',
    '用户名不能超过 128',
  )
  throwsDb(() => normalizeCreateInput({ ...base, notes: 9 }), 'INVALID_INPUT', '备注必须是字符串')
  throwsDb(
    () => normalizeCreateInput({ ...base, notes: 'n'.repeat(2001) }),
    'INVALID_INPUT',
    '备注不能超过 2000',
  )
  throwsDb(
    () => normalizeCreateInput({ ...base, type: 'postgres', schema: 5 }),
    'INVALID_INPUT',
    'schema必须是字符串',
  )
  throwsDb(
    () => normalizeCreateInput({ ...base, type: 'postgres', schema: 's'.repeat(129) }),
    'INVALID_INPUT',
    'schema不能超过 128',
  )
  // URL 超长（类型允许 URL 的 mysql）。
  throwsDb(
    () => normalizeCreateInput({ ...base, host: undefined, url: `mysql://${'a'.repeat(2048)}` }),
    'INVALID_INPUT',
    'URL不能超过 2048',
  )
  // 首尾空白被 trim；空串等同未提供。
  const trimmed = normalizeCreateInput({ ...base, host: '  h.example  ', username: '  u  ' })
  assert.equal(trimmed.host, 'h.example')
  assert.equal(trimmed.username, 'u')
  assert.equal(normalizeCreateInput({ ...base, username: '   ' }).username, undefined)
})

test('模型：端口数值 / 字符串 / 上下界与非整数', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  assert.equal(normalizeCreateInput({ ...base, port: 1 }).port, 1)
  assert.equal(normalizeCreateInput({ ...base, port: 65535 }).port, 65535)
  assert.equal(normalizeCreateInput({ ...base, port: '3307' }).port, 3307)
  assert.equal(normalizeCreateInput({ ...base, port: ' 3308 ' }).port, 3308)
  // 空值落类型默认端口。
  for (const empty of [undefined, null, '']) {
    assert.equal(normalizeCreateInput({ ...base, port: empty }).port, 3306)
  }
  for (const bad of [0, 65536, -1, 1.5, '0', '65536', 'abc', '1.5', [3306], {}]) {
    throwsDb(() => normalizeCreateInput({ ...base, port: bad }), 'INVALID_INPUT', '端口必须是 1–65535 的整数')
  }
})

test('模型：sslMode 非法取值与无法解析的 URL 回落默认', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  throwsDb(
    () => normalizeCreateInput({ ...base, sslMode: 'bogus' }),
    'INVALID_INPUT',
    'sslMode 只能是',
  )
  throwsDb(() => normalizeCreateInput({ ...base, sslMode: 1 }), 'INVALID_INPUT', 'sslMode 只能是')
  // 空串也不在四档内。
  throwsDb(() => normalizeCreateInput({ ...base, sslMode: '   ' }), 'INVALID_INPUT', 'sslMode 只能是')
  // 形状像 URL 但 new URL 抛错：严格 sslMode 推断走 catch，回落默认 prefer。
  const weird = normalizeCreateInput({ ...base, host: undefined, url: 'mysql://[' })
  assert.equal(weird.sslMode, 'prefer')
  // patch 里的 null 表示「清除」，合并后由 service 删除字段。
  const patch = normalizePatchInput({ sslMode: null })
  assert.equal(patch.sslMode, undefined)
  assert.equal(Object.hasOwn(patch, 'sslMode'), true)
})

test('模型：database 数字 / 长度与 Redis 编号边界', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  assert.equal(normalizeCreateInput({ ...base, database: 0 }).database, '0')
  assert.equal(normalizeCreateInput({ ...base, database: 12 }).database, '12')
  assert.equal(normalizeCreateInput({ ...base, database: '  app  ' }).database, 'app')
  assert.equal(normalizeCreateInput({ ...base, database: '   ' }).database, undefined)
  throwsDb(() => normalizeCreateInput({ ...base, database: -1 }), 'INVALID_INPUT', '非负整数')
  throwsDb(() => normalizeCreateInput({ ...base, database: 1.5 }), 'INVALID_INPUT', '非负整数')
  throwsDb(() => normalizeCreateInput({ ...base, database: true }), 'INVALID_INPUT', 'database 必须是字符串')
  throwsDb(
    () => normalizeCreateInput({ ...base, database: 'd'.repeat(129) }),
    'INVALID_INPUT',
    'database 不能超过 128',
  )
  // Redis 只接受 0–15 的规范整数串。
  const redis = { name: 'r', type: 'redis', host: 'h' }
  assert.equal(normalizeCreateInput({ ...redis, database: '0' }).database, '0')
  assert.equal(normalizeCreateInput({ ...redis, database: 15 }).database, '15')
  for (const bad of ['16', '01', '1.0', '-1', 'x']) {
    throwsDb(() => normalizeCreateInput({ ...redis, database: bad }), 'INVALID_INPUT', 'Redis 的 database')
  }
})

test('模型：密码不 trim、空串视为未提供、类型与长度校验', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  assert.equal(normalizeCreateInput({ ...base, password: '  p  ' }).password, '  p  ')
  assert.equal(normalizeCreateInput({ ...base, password: '' }).password, undefined)
  assert.equal(normalizeCreateInput({ ...base, password: null }).password, undefined)
  throwsDb(() => normalizeCreateInput({ ...base, password: 123 }), 'INVALID_INPUT', '密码必须是字符串')
  throwsDb(
    () => normalizeCreateInput({ ...base, password: 'p'.repeat(4097) }),
    'INVALID_INPUT',
    '密码不能超过 4096',
  )
  // 恰好 4096 合法。
  assert.equal(normalizeCreateInput({ ...base, password: 'p'.repeat(4096) }).password.length, 4096)
})

test('模型：URL 形状 / scheme 大小写 / 与 host 二选一', () => {
  const base = { name: 'a', type: 'mysql' }
  // 缺 scheme://。
  throwsDb(() => normalizeCreateInput({ ...base, url: 'localhost:3306' }), 'INVALID_INPUT', 'URL 必须形如')
  throwsDb(() => normalizeCreateInput({ ...base, url: 'mysql:/h' }), 'INVALID_INPUT', 'URL 必须形如')
  // scheme 大小写不敏感。
  assert.equal(normalizeCreateInput({ ...base, url: 'MYSQL://h/db' }).url, 'MYSQL://h/db')
  // scheme 与类型不匹配。
  throwsDb(() => normalizeCreateInput({ ...base, url: 'mongodb://h/db' }), 'INVALID_INPUT', 'scheme 必须是')
  // host 与 url 都缺失。
  throwsDb(() => normalizeCreateInput({ ...base }), 'INVALID_INPUT', '至少填一个')
  throwsDb(() => normalizeCreateInput({ name: 'a' }), 'UNKNOWN_TYPE', '不支持的连接类型')
})

test('模型：布尔与颜色字段只接受枚举值', () => {
  const base = { name: 'a', type: 'mysql', host: 'h' }
  throwsDb(
    () => normalizeCreateInput({ ...base, allowWrites: 'yes' }),
    'INVALID_INPUT',
    'allowWrites必须是布尔值',
  )
  throwsDb(() => normalizeCreateInput({ ...base, color: 'pink' }), 'INVALID_INPUT', 'color 只能是')
  throwsDb(() => normalizeCreateInput({ ...base, color: 7 }), 'INVALID_INPUT', 'color 只能是')
  assert.equal(normalizeCreateInput({ ...base, color: ' purple ' }).color, 'purple')
  // 空串 / 空白不是合法颜色（只有 undefined / null 才落默认值）。
  throwsDb(() => normalizeCreateInput({ ...base, color: '   ' }), 'INVALID_INPUT', 'color 只能是')
  assert.equal(normalizeCreateInput({ ...base, allowWrites: undefined }).allowWrites, false)
  // patch 上的 readOnly 也必须是布尔。
  throwsDb(() => normalizePatchInput({ readOnly: 'true' }), 'INVALID_INPUT', 'readOnly必须是布尔值')
})

test('模型：normalizeComplete 非对象与 SQLite 禁用字段逐个报错', () => {
  for (const bad of [null, 'str', 42, [], undefined]) {
    throwsDb(() => normalizeCreateInput(bad), 'INVALID_INPUT', '连接参数必须是对象')
  }
  const sqlite = { name: 'file', type: 'sqlite', host: '/tmp/a.db' }
  throwsDb(() => normalizeCreateInput({ ...sqlite, port: 3306 }), 'INVALID_INPUT', '不使用端口')
  throwsDb(() => normalizeCreateInput({ ...sqlite, username: 'u' }), 'INVALID_INPUT', '不使用用户名')
  throwsDb(() => normalizeCreateInput({ ...sqlite, password: 'p' }), 'INVALID_INPUT', '不使用密码')
  throwsDb(() => normalizeCreateInput({ ...sqlite, database: 'd' }), 'INVALID_INPUT', '不使用 database')
  throwsDb(() => normalizeCreateInput({ ...sqlite, url: 'sqlite://a.db' }), 'INVALID_INPUT', '不使用 URL')
  throwsDb(() => normalizeCreateInput({ ...sqlite, sslMode: 'prefer' }), 'INVALID_INPUT', '不使用 sslMode')
  // SQLite 的 host 是文件路径，允许超过 255 但不超过 4096。
  assert.ok(normalizeCreateInput({ ...sqlite, host: `/${'a'.repeat(300)}.db` }).host.length > 255)
  throwsDb(
    () => normalizeCreateInput({ ...sqlite, host: 'a'.repeat(4097) }),
    'INVALID_INPUT',
    '文件路径不能超过 4096',
  )
  // MySQL 不支持 schema。
  throwsDb(
    () => normalizeCreateInput({ name: 'm', type: 'mysql', host: 'h', schema: 's' }),
    'INVALID_INPUT',
    'MySQL 连接不使用 schema',
  )
})

test('模型：SQLite 路径展开（~ / 相对路径 / 绝对路径）', () => {
  assert.equal(resolveSqlitePath('~'), homedir())
  assert.equal(resolveSqlitePath('~/x.db'), resolve(homedir(), 'x.db'))
  assert.equal(resolveSqlitePath('~\\x.db'), resolve(homedir(), 'x.db'))
  assert.equal(resolveSqlitePath('rel/a.db'), resolve(process.cwd(), 'rel/a.db'))
  assert.equal(resolveSqlitePath('/abs/a.db'), '/abs/a.db')
  const created = normalizeCreateInput({ name: 'f', type: 'sqlite', host: '  ~/demo.db  ' })
  assert.equal(created.host, resolve(homedir(), 'demo.db'))
})

test('模型：patch 非对象与逐字段规范化', () => {
  for (const bad of [null, [], 42, 'x']) {
    throwsDb(() => normalizePatchInput(bad), 'INVALID_INPUT', 'patch 必须是对象')
  }
  const patch = normalizePatchInput({
    name: '  n  ',
    host: '  h  ',
    port: '3307',
    username: '  u  ',
    database: 5,
    schema: '  s  ',
    url: '  mysql://h/db  ',
    notes: '  note  ',
    color: ' blue ',
  })
  assert.equal(patch.name, 'n')
  assert.equal(patch.host, 'h')
  assert.equal(patch.port, 3307)
  assert.equal(patch.username, 'u')
  assert.equal(patch.database, '5')
  assert.equal(patch.schema, 's')
  assert.equal(patch.url, 'mysql://h/db')
  assert.equal(patch.notes, 'note')
  assert.equal(patch.color, 'blue')
  // 空值规范化成 undefined（service 据此删除字段）。
  const cleared = normalizePatchInput({ host: '', username: null, notes: '   ' })
  assert.equal(cleared.host, undefined)
  assert.equal(cleared.username, undefined)
  assert.equal(cleared.notes, undefined)
  // 出错时带上字段名。
  throwsDb(() => normalizePatchInput({ database: -2 }), 'INVALID_INPUT', '非负整数')
  throwsDb(() => normalizePatchInput({ port: 0 }), 'INVALID_INPUT', '端口必须是')
  throwsDb(() => normalizePatchInput({ url: 'nope' }), 'INVALID_INPUT', 'URL 必须形如')
})

test('模型：无 @ 的畸形凭据 URL 整段遮蔽，非法百分号编码键仍能脱敏', () => {
  // new URL 解析失败且没有 @：按「缺 host 的凭据」整段遮掉。
  assert.equal(maskUrl('mysql://u:pass'), 'mysql://***:***')
  assert.equal(maskUrl('mysql://user:pass#frag'), 'mysql://***:***')
  assert.equal(urlHasPassword('mysql://u:pass'), true)
  // host:3306 是正常地址，不能被当成凭据。
  assert.equal(maskUrl('mysql://h:3306'), 'mysql://h:3306')
  assert.equal(urlHasPassword('mysql://h:3306'), false)
  // query 键 decodeURIComponent 抛错时保留原串继续判断（非法编码仍然遮住敏感值）。
  const masked = maskUrl('mysql://h/db?password%ZZ=s3cret&safe=1')
  assert.equal(masked, 'mysql://h/db?password%ZZ=***&safe=1')
  assert.equal(masked.includes('s3cret'), false)
  // 非敏感键的非法编码不误伤。
  assert.equal(maskUrl('mysql://h/db?na%ZZme=ok'), 'mysql://h/db?na%ZZme=ok')
  // 无法解析、无 @、也不像凭据：原样返回，但 query 仍然脱敏。
  assert.equal(maskUrl('mysql://[/x?password=abc'), 'mysql://[/x?password=***')
  assert.equal(maskUrl('mysql://[/x'), 'mysql://[/x')
})

test('模型：副本名裁剪、空名兜底与 999 次重名耗尽', () => {
  assert.equal(uniqueCopyName('   ', []), '副本')
  assert.equal(uniqueCopyName('  a  ', []), 'a')
  const long = 'a'.repeat(80)
  const longCopy = uniqueCopyName(long, [{ id: 'c_aaaaaaaaaa', name: long }])
  assert.equal(longCopy.length, 80)
  assert.ok(longCopy.endsWith(' 2'))
  // 大小写不敏感冲突同样递增。
  assert.equal(uniqueCopyName('A', [{ id: 'c_aaaaaaaaaa', name: 'a' }]), 'A 2')
  // 主名 + 2…999 都被占用时抛 LIMIT_REACHED。
  const taken = [{ id: 'c_aaaaaaaaaa', name: 'a' }]
  for (let index = 2; index <= 999; index += 1) {
    taken.push({ id: `c_${String(index).padStart(10, '0')}`, name: `a ${index}` })
  }
  throwsDb(() => uniqueCopyName('a', taken), 'LIMIT_REACHED', '同名副本过多')
})

test('模型：旧记录宽松迁移未知类型 / 空对象 / 非法字段', () => {
  const empty = normalizeStored({})
  assert.equal(empty.id, '')
  assert.equal(empty.name, '未命名连接')
  assert.equal(empty.type, '')
  assert.equal(empty.port, undefined)
  assert.equal(empty.sslMode, 'prefer')
  assert.equal(empty.color, 'default')
  assert.equal(empty.createdAt, new Date(0).toISOString())
  assert.equal(empty.updatedAt, empty.createdAt)
  assert.equal(empty.allowWrites, false)

  const unknown = normalizeStored({ id: 'c_abcdefghij', name: '  x  ', type: 'oracle', port: 99999 })
  assert.equal(unknown.name, 'x')
  assert.equal(unknown.port, undefined)
  const view = toView(unknown)
  assert.equal(view.supported, false)
  assert.equal(view.kind, 'unsupported')
  assert.equal(view.typeLabel, 'oracle')

  // mysql 的非法 port 回落到类型默认端口；空串字段被丢弃。
  const mysql = normalizeStored({
    id: 'c_abcdefghij',
    name: 'm',
    type: 'mysql',
    port: 0,
    host: '',
    password: '',
    allowWrites: 'true',
    color: 'pink',
    createdAt: '',
  })
  assert.equal(mysql.port, 3306)
  assert.equal(mysql.host, undefined)
  assert.equal(mysql.password, undefined)
  assert.equal(mysql.allowWrites, false)
  assert.equal(mysql.color, 'default')
  assert.equal(mysql.createdAt, new Date(0).toISOString())
})

// ---------------------------------------------------------------------------
// 连接服务
// ---------------------------------------------------------------------------

test('连接服务：types 查询与非法 query', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    const all = await service.types()
    assert.equal(all.ok, true)
    assert.equal(all.count, 5)
    // 非对象入参按空对象处理。
    const junk = await service.types('junk')
    assert.equal(junk.ok, true)
    assert.equal(junk.count, 5)
    // key 命中。
    const byKey = await service.types({ query: 'my' })
    assert.deepEqual(byKey.types.map(item => item.key), ['mysql'])
    // label 命中（大小写不敏感）。
    const byLabel = await service.types({ query: 'REDIS' })
    assert.deepEqual(byLabel.types.map(item => item.key), ['redis'])
    // query 非字符串。
    const bad = await service.types({ query: 42 })
    assert.equal(bad.ok, false)
    assert.equal(bad.error.code, 'INVALID_INPUT')
    assert.equal(bad.error.field, 'query')
    // 无命中时 count 为 0。
    const none = await service.types({ query: 'zzz' })
    assert.equal(none.count, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：list 的类型 / 模糊查询过滤与非法参数', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    assert.equal((await service.create({ name: 'alpha', type: 'mysql', host: 'db.one', notes: '主库' })).ok, true)
    assert.equal((await service.create({ name: 'beta', type: 'redis', host: 'cache.one', database: '1' })).ok, true)

    assert.equal((await service.list()).total, 2)
    // 非对象入参按空对象处理。
    assert.equal((await service.list('junk')).total, 2)
    // type 精确过滤。
    const redisOnly = await service.list({ type: 'redis' })
    assert.equal(redisOnly.total, 1)
    assert.equal(redisOnly.connections[0].name, 'beta')
    // 空 type 视为不过滤。
    assert.equal((await service.list({ type: '' })).total, 2)
    // 模糊匹配 name / host / notes，大小写不敏感。
    assert.equal((await service.list({ query: 'ALPHA' })).total, 1)
    assert.equal((await service.list({ query: 'db.one' })).total, 1)
    assert.equal((await service.list({ query: '主库' })).total, 1)
    assert.equal((await service.list({ query: 'nope' })).total, 0)

    for (const bad of [{ query: 42 }, { type: 42 }]) {
      const result = await service.list(bad)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'INVALID_INPUT')
    }
    const unknownType = await service.list({ type: 'oracle' })
    assert.equal(unknownType.ok, false)
    assert.equal(unknownType.error.code, 'UNKNOWN_TYPE')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：get / requireRecord 的 id 校验与 NOT_FOUND', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    const created = await service.create({ name: 'one', type: 'mysql', host: 'h' })
    assert.equal(created.ok, true)
    const id = created.connection.id
    const found = await service.get(id)
    assert.equal(found.ok, true)
    assert.equal(found.connection.id, id)

    for (const bad of [undefined, null, '', '   ', 42]) {
      const result = await service.get(bad)
      assert.equal(result.ok, false)
      assert.equal(result.error.code, 'INVALID_INPUT')
      assert.equal(result.error.field, 'id')
    }
    const missing = await service.get('c_missingaaa')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'NOT_FOUND')

    throwsDb(() => service.requireRecord(undefined), 'INVALID_INPUT', '缺少连接 id')
    throwsDb(() => service.requireRecord('c_missingaaa'), 'NOT_FOUND', '找不到 id')
    assert.equal(service.requireRecord(id).id, id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：达到 200 条上限时 create / duplicate 返回 LIMIT_REACHED', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const records = Array.from({ length: LIMITS.maxConnections }, (_unused, index) => rawRecord(index))
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: records,
    }))
    const store = makeStore(file)
    await store.load()
    const service = createConnectionsService({ store, pool: fakePool() })
    assert.equal(service.records().length, LIMITS.maxConnections)

    const created = await service.create({ name: 'overflow', type: 'mysql', host: 'h' })
    assert.equal(created.ok, false)
    assert.equal(created.error.code, 'LIMIT_REACHED')
    assert.match(created.error.message, /最多保存 200 个/)

    const copied = await service.duplicate(records[0].id)
    assert.equal(copied.ok, false)
    assert.equal(copied.error.code, 'LIMIT_REACHED')
    assert.equal(service.records().length, LIMITS.maxConnections)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：duplicate 名称参数边界与源 id 校验', async () => {
  const dir = workspace()
  try {
    const { service } = await makeService(dir)
    const created = await service.create({ name: 'src', type: 'mysql', host: 'h' })
    assert.equal(created.ok, true)
    const id = created.connection.id

    // 空白名称回落默认「x 副本」。
    const blank = await service.duplicate(id, '   ')
    assert.equal(blank.ok, true)
    assert.equal(blank.connection.name, 'src 副本')
    // 显式名称。
    const named = await service.duplicate(id, '  自定义  ')
    assert.equal(named.ok, true)
    assert.equal(named.connection.name, '自定义')
    // null 等同未传。
    const nullName = await service.duplicate(id, null)
    assert.equal(nullName.ok, true)
    assert.equal(nullName.connection.name, 'src 副本 2')
    // 非字符串名称。
    const badName = await service.duplicate(id, 42)
    assert.equal(badName.ok, false)
    assert.equal(badName.error.code, 'INVALID_INPUT')
    assert.equal(badName.error.field, 'newName')
    // 源 id 非法 / 不存在。
    const noId = await service.duplicate(undefined)
    assert.equal(noId.ok, false)
    assert.equal(noId.error.code, 'INVALID_INPUT')
    const missing = await service.duplicate('c_missingaaa')
    assert.equal(missing.ok, false)
    assert.equal(missing.error.code, 'NOT_FOUND')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：test 使用 profile 时临时连接不落盘，驱动失败转失败信封', async () => {
  const dir = workspace()
  try {
    const { store, service } = await makeService(dir)
    const result = await service.test({ profile: { name: 'probe', type: 'mysql', host: 'h' } })
    assert.equal(result.ok, true)
    assert.equal(result.result.serverVersion, 'fake')
    // profile 分支不写盘。
    assert.equal(store.snapshot().connections.length, 0)
    assert.equal(service.records().length, 0)

    // profile 校验失败。
    const invalid = await service.test({ profile: { name: '', type: 'mysql', host: 'h' } })
    assert.equal(invalid.ok, false)
    assert.equal(invalid.error.code, 'INVALID_INPUT')

    // 缺 id 且没有 profile。
    const noId = await service.test({})
    assert.equal(noId.ok, false)
    assert.equal(noId.error.code, 'INVALID_INPUT')
    const junk = await service.test('junk')
    assert.equal(junk.ok, false)
    assert.equal(junk.error.code, 'INVALID_INPUT')

    // 驱动抛错时转成失败信封（错误码保留）。
    const failing = createConnectionsService({
      store,
      pool: fakePool({
        run: async () => { throw new DbError('CONNECTION_FAILED', '连接失败') },
      }),
    })
    const failed = await failing.test({ profile: { name: 'probe', type: 'mysql', host: 'h' } })
    assert.equal(failed.ok, false)
    assert.equal(failed.error.code, 'CONNECTION_FAILED')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('连接服务：删除时内层名称二次不一致返回 CONFIRM_MISMATCH', async () => {
  const recordWithName = name => ({
    id: 'c_aaaaaaaaaa',
    name,
    type: 'mysql',
    host: 'h',
    port: 3306,
    allowWrites: false,
    color: 'default',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  })
  // 假 store：snapshot 给旧名字，事务内的 current 已被另一个写入者改名。
  const fakeStore = {
    file: '/private/tmp/fake-connections.json',
    revision: 0,
    status: () => ({ revision: 0 }),
    load: async () => fakeStore.snapshot(),
    snapshot: () => ({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [recordWithName('旧名')],
    }),
    update: async mutate => mutate({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [recordWithName('被并发改名')],
    }),
    updateSync: () => { throw new Error('unused') },
  }
  const service = createConnectionsService({ store: fakeStore, pool: fakePool() })
  const result = await service.remove('c_aaaaaaaaaa', '旧名')
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'CONFIRM_MISMATCH')
  assert.equal(result.error.field, 'confirmName')
})

test('连接服务：isOk / isSupportedDbType 辅助判定', () => {
  assert.equal(isOk({ ok: true, connection: { id: 'x' } }), true)
  assert.equal(isOk({ ok: false, error: { code: 'NOT_FOUND', message: 'x' } }), false)
  assert.equal(isSupportedDbType('mysql'), true)
  assert.equal(isSupportedDbType('sqlite'), true)
  assert.equal(isSupportedDbType('oracle'), false)
  assert.equal(isSupportedDbType(42), false)
})

// ---------------------------------------------------------------------------
// 存储：注入 fs 的失败面
// ---------------------------------------------------------------------------

test('存储：目录 / 文件 chmod 失败不阻塞写盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const messages = []
    const store = makeStore(file, {
      onError: message => messages.push(message),
      fs: fspStub({
        chmod: async (path, mode) => {
          if (path === dir || path === file) throw new Error('chmod denied')
          await fsp.chmod(path, mode)
        },
      }),
    })
    await store.load()
    await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 1)
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    assert.equal(store.revision, 1)
    // 两种 chmod 失败都被静默吞掉：权限收紧是加固项，不告警也不影响落盘。
    assert.deepEqual(messages, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：临时文件与目录 fsync 失败只告警，写入仍然成功', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const messages = []
    const store = makeStore(file, {
      onError: message => messages.push(message),
      fs: fspStub({
        open: async (path, flags) => {
          if (path.endsWith('.tmp') || path === dir) throw new Error('open denied')
          const handle = await fsp.open(path, flags)
          return { sync: () => handle.sync(), close: () => handle.close() }
        },
      }),
    })
    await store.load()
    await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 1)
    assert.ok(messages.some(message => message.includes('fsync 失败')))
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：rename 失败时清理临时文件并抛原始错误', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = makeStore(file, {
      fs: fspStub({
        rename: async () => { throw new Error('rename denied') },
      }),
    })
    await store.load()
    await assert.rejects(
      () => store.update(state => ({ ...state, connections: [rawRecord(1)] })),
      /rename denied/,
    )
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    assert.equal(existsSync(file), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：写前 reload 发现磁盘被改，CONFLICT 且不覆盖', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    let reads = 0
    const handEdited = JSON.stringify({
      version: STATE_VERSION,
      revision: 0,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [],
    })
    const store = makeStore(file, {
      fs: fspStub({
        readFile: async path => {
          reads += 1
          // 第 1 次是 load，第 2 次是写前 reload：此时磁盘已被手工改过。
          if (reads === 1) {
            const error = new Error('missing')
            error.code = 'ENOENT'
            throw error
          }
          if (reads === 2) return handEdited
          return fsp.readFile(path, 'utf8')
        },
      }),
    })
    await store.load()
    let conflict
    try {
      await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
      assert.fail('应收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /手工编辑/)
    assert.equal(existsSync(file), false, '冲突时不能覆盖磁盘')
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    // 冲突后内存切到磁盘版本（revision 0、空列表）。
    assert.equal(store.revision, 0)
    assert.deepEqual(store.snapshot().connections, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：写临时文件期间磁盘被改，rename 前二次校验拦下并清理 tmp', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    let reads = 0
    const changed = JSON.stringify({
      version: STATE_VERSION,
      revision: 2,
      updatedAt: '2026-02-02T00:00:00.000Z',
      connections: [rawRecord(9)],
    })
    const store = makeStore(file, {
      fs: fspStub({
        readFile: async path => {
          reads += 1
          // load、写前 reload 都还没看到文件；写 tmp 后的 rename 前校验才看到。
          if (reads <= 2) {
            const error = new Error('missing')
            error.code = 'ENOENT'
            throw error
          }
          if (reads === 3) return changed
          return fsp.readFile(path, 'utf8')
        },
      }),
    })
    await store.load()
    let conflict
    try {
      await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
      assert.fail('应收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /revision 2/)
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    assert.equal(existsSync(file), false, '冲突时不能落盘')
    assert.equal(store.revision, 2)
    assert.deepEqual(store.snapshot().connections.map(record => record.name), ['conn-9'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：rename 后再读发现版本被改，CONFLICT 并采用磁盘版本', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    let reads = 0
    const changed = JSON.stringify({
      version: STATE_VERSION,
      revision: 7,
      updatedAt: '2026-02-02T00:00:00.000Z',
      connections: [rawRecord(9)],
    })
    const store = makeStore(file, {
      fs: fspStub({
        readFile: async path => {
          reads += 1
          // load / 写前 reload / rename 前校验 都看不到文件；rename 后再读才看到。
          if (reads <= 3) {
            const error = new Error('missing')
            error.code = 'ENOENT'
            throw error
          }
          if (reads === 4) return changed
          return fsp.readFile(path, 'utf8')
        },
      }),
    })
    await store.load()
    let conflict
    try {
      await store.update(state => ({ ...state, connections: [rawRecord(1)] }))
      assert.fail('应收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /revision 7/)
    assert.equal(store.revision, 7)
    assert.deepEqual(store.snapshot().connections.map(record => record.name), ['conn-9'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：损坏留档 rename / chmod 失败时降级并告警', async () => {
  const dir = workspace()
  try {
    // rename 失败：原文件保留，按空状态启动。
    const file = join(dir, 'connections.json')
    writeFileSync(file, '{ not json')
    const renameMessages = []
    const renameFail = makeStore(file, {
      onError: message => renameMessages.push(message),
      fs: fspStub({
        rename: async () => { throw new Error('rename denied') },
      }),
    })
    await renameFail.load()
    assert.equal(renameFail.snapshot().connections.length, 0)
    assert.equal(existsSync(file), true, '留档失败时不能丢掉原文件')
    assert.equal(renameFail.status().lastBackup, undefined)
    assert.ok(renameMessages.some(message => message.includes('留档失败')))

    // chmod 失败：留档仍然成功，status 回显路径。
    writeFileSync(file, '{ still not json')
    const chmodMessages = []
    const chmodFail = makeStore(file, {
      onError: message => chmodMessages.push(message),
      fs: fspStub({
        chmod: async (path, mode) => {
          if (path.includes('.corrupt-')) throw new Error('chmod denied')
          await fsp.chmod(path, mode)
        },
      }),
    })
    await chmodFail.load()
    const backup = chmodFail.status().lastBackup
    assert.ok(backup !== undefined)
    assert.ok(backup.file.includes('.corrupt-'))
    assert.equal(existsSync(backup.file), true)
    assert.ok(chmodMessages.some(message => message.includes('已留档')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：顶层是数组 / 版本不符时按损坏留档', async () => {
  const dir = workspace()
  try {
    const cases = [
      ['数组', '[]'],
      ['版本不符', JSON.stringify({ version: 2, updatedAt: '2026-01-01T00:00:00.000Z', connections: [] })],
    ]
    for (const [label, text] of cases) {
      const file = join(dir, `state-${label}.json`)
      writeFileSync(file, text)
      const messages = []
      const store = makeStore(file, { onError: message => messages.push(message) })
      await store.load()
      assert.equal(store.snapshot().connections.length, 0, label)
      assert.ok(store.status().lastBackup !== undefined, label)
      assert.ok(store.status().lastBackup.file.includes('.corrupt-'), label)
      assert.ok(messages.some(message => message.includes('留档')), label)
      assert.equal(existsSync(file), false, `${label}：损坏文件应被改名`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：丢弃留档写失败只告警，不阻止本次写盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [rawRecord(1), 42],
    }))
    const messages = []
    const store = makeStore(file, {
      onError: message => messages.push(message),
      fs: fspStub({
        writeFile: async (path, text, mode) => {
          if (path.includes('.dropped-')) throw new Error('archive denied')
          await fsp.writeFile(path, text, { mode })
        },
      }),
    })
    await store.load()
    assert.equal(store.snapshot().connections.length, 1)
    await store.update(state => ({ ...state, connections: [...state.connections, rawRecord(2)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 2)
    assert.ok(messages.some(message => message.includes('丢弃留档失败')))
    assert.equal(store.status().droppedRecords, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：丢弃留档 chmod 失败只告警，不影响本次写盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    writeFileSync(file, JSON.stringify({
      version: STATE_VERSION,
      updatedAt: '2026-01-01T00:00:00.000Z',
      connections: [rawRecord(1), { name: '缺少 id' }],
    }))
    const messages = []
    const store = makeStore(file, {
      onError: message => messages.push(message),
      fs: fspStub({
        chmod: async (path, mode) => {
          if (path.includes('.dropped-')) throw new Error('chmod denied')
          await fsp.chmod(path, mode)
        },
      }),
    })
    await store.load()
    await store.update(state => ({ ...state, connections: [...state.connections, rawRecord(2)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 2)
    assert.ok(messages.some(message => message.includes('丢弃留档失败')))
    assert.equal(readdirSync(dir).filter(name => name.includes('.dropped-')).length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：默认 fs 在 rename 目标为目录时清理临时文件', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'state-as-directory.json')
    mkdirSync(file)
    const messages = []
    const store = makeStore(file, { onError: message => messages.push(message) })
    await store.load()
    assert.equal(store.snapshot().connections.length, 0)
    assert.ok(messages.some(message => message.includes('读取失败')))
    await assert.rejects(() => store.update(state => ({ ...state, connections: [rawRecord(1)] })))
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 存储：同步兜底写盘
// ---------------------------------------------------------------------------

test('存储：updateSync 正常写盘读回旧文件版本并递增 revision', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = makeStore(file)
    await store.load()
    assert.equal(store.file, file)
    // 第一次：文件不存在，按内存快照写。
    store.updateSync(state => ({ ...state, connections: [rawRecord(1)] }))
    assert.equal(store.revision, 1)
    // 第二次：文件存在且版本匹配，走「读盘 → 校验 → 写」分支。
    store.updateSync(state => ({ ...state, connections: [...state.connections, rawRecord(2)] }))
    assert.equal(store.revision, 2)
    const onDisk = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(onDisk.revision, 2)
    assert.equal(onDisk.connections.length, 2)
    assert.equal(onDisk.version, STATE_VERSION)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：updateSync 版本冲突时写侧车文件且不覆盖磁盘', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = makeStore(file)
    await store.load()
    store.updateSync(state => ({ ...state, connections: [rawRecord(1)] }))
    store.updateSync(state => ({ ...state, connections: [...state.connections, rawRecord(2)] }))
    assert.equal(store.revision, 2)

    // 另一个实例先写了一次（磁盘到 revision 3）。
    const other = makeStore(file)
    await other.load()
    await other.update(state => ({ ...state, connections: [...state.connections, rawRecord(3)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 3)

    const messages = []
    const stale = makeStore(file, { onError: message => messages.push(message) })
    await stale.load()
    assert.equal(stale.revision, 3)
    // 让磁盘再前进一次，模拟「退出前发现磁盘已更新」。
    await other.update(state => ({ ...state, connections: state.connections }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 4)

    let conflict
    try {
      stale.updateSync(state => ({ ...state, connections: [...state.connections, rawRecord(8)] }))
      assert.fail('应收到 CONFLICT')
    } catch (error) {
      conflict = error
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.match(conflict.message, /退出前的同步写入未覆盖磁盘/)
    const sidecars = readdirSync(dir).filter(name => name.includes('.conflict-'))
    assert.equal(sidecars.length, 1)
    assert.equal(conflict.hint.includes(sidecars[0]), true)
    assert.ok(messages.some(message => message.includes('另存为')))
    // 磁盘仍是另一个实例的最后一次内容（3 条）。
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：updateSync 目标路径是目录时清理临时文件并抛错', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'sync-as-directory.json')
    mkdirSync(file)
    const store = makeStore(file)
    await store.load()
    assert.throws(
      () => store.updateSync(state => ({ ...state, connections: [rawRecord(1)] })),
    )
    assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.tmp')), [])
    assert.equal(existsSync(file), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：updateSync 状态目录已删除时跳过退出前写入', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const store = makeStore(file)
    await store.load()
    rmSync(dir, { recursive: true, force: true })
    assert.throws(
      () => store.updateSync(state => ({ ...state, connections: [rawRecord(1)] })),
      error => error instanceof DbError && error.code === 'IO_ERROR',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：updateSync 冲突侧车写失败时仍抛 CONFLICT', async () => {
  const dir = workspace()
  try {
    const file = join(dir, 'connections.json')
    const first = makeStore(file)
    await first.load()
    await first.update(state => ({ ...state, connections: [rawRecord(1)] }))

    const stale = makeStore(file)
    await stale.load()
    assert.equal(stale.revision, 1)
    await first.update(state => ({ ...state, connections: [...state.connections, rawRecord(2)] }))
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 2)

    // 目录去掉写权限：冲突侧车写不出去，但绝不能覆盖磁盘。
    chmodSync(dir, 0o500)
    let conflict
    try {
      stale.updateSync(state => ({ ...state, connections: [...state.connections, rawRecord(3)] }))
      assert.fail('应收到 CONFLICT')
    } catch (error) {
      conflict = error
    } finally {
      chmodSync(dir, 0o700)
    }
    assert.equal(conflict.code, 'CONFLICT')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).revision, 2)
    assert.equal(readdirSync(dir).filter(name => name.includes('.conflict-')).length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：同步写盘时目录 fsync 失败被吞掉（不留可读权限）', async () => {
  const dir = workspace()
  const inner = join(dir, 'no-read')
  try {
    mkdirSync(inner, { mode: 0o700 })
    // 去掉目录读权限：临时文件与 rename 仍可完成，但 open(dir, 'r') 会 EACCES。
    chmodSync(inner, 0o300)
    const file = join(inner, 'connections.json')
    const store = makeStore(file)
    await store.load()
    store.updateSync(state => ({ ...state, connections: [rawRecord(1)] }))
    assert.equal(store.revision, 1)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).connections.length, 1)
  } finally {
    try {
      chmodSync(inner, 0o700)
    } catch {
      // 目录已被清理时忽略。
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('存储：空文档工厂抛错时并发 load 共享失败且可重试', async () => {
  const dir = workspace()
  try {
    let calls = 0
    const store = createJsonStore({
      file: join(dir, 'connections.json'),
      version: STATE_VERSION,
      empty: () => {
        calls += 1
        // 第 1 次是 createJsonStore 的初始状态；之后读盘失败时抛错，验证重试路径。
        if (calls === 1) return emptyConnections(new Date())
        throw new Error('empty failed')
      },
      sanitize: sanitizeConnections,
    })
    await assert.rejects(() => store.load(), /empty failed/)
    // loading 缓存必须复位，第二次 load 才会重新尝试（而不是复用已 reject 的 promise）。
    await assert.rejects(() => store.load(), /empty failed/)
    assert.equal(calls, 3)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
