/**
 * db_* 工具兜底：
 *   - 带 id 的 11 个打开 / 访问连接工具按 `$DSH_HOME/state/db-connections/connections.json`
 *     查 SQLite host，命中受保护路径拒绝、未命中放行；
 *   - create / update 的 host（sqlite 按 workbench 规则相对 process.cwd() 解析）与 url；
 *   - 任意 db_* 递归 sql 字段里的字面量（含 ATTACH / file URL / 百分号编码）；
 *   - 状态文件缺失 / 损坏 / 结构异常时静默跳过 id 查找但仍检查 host / sql；
 *   - $DSH_HOME 优先、`~` 展开、空值回退 `~/.dsh`，且绝不触碰真实 ~/.dsh，密码不进日志 / 拒绝原因。
 */

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHarness, createWorkspace } from './helpers.mjs'

// 在改 HOME / DSH_HOME 之前记录真实 home 与连接状态文件的快照（只看元数据，不做内容访问）。
const originalHome = process.env.HOME
const originalDshHome = process.env.DSH_HOME
const realHome = homedir()
const realConnections = join(realHome, '.dsh', 'state', 'db-connections', 'connections.json')
const snapshot = (file) => {
  const info = statSync(file, { throwIfNoEntry: false })
  return info === undefined ? null : { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino }
}
const realBefore = snapshot(realConnections)

const ws = createWorkspace()
const spaceDir = join(ws.root, 'secret folder')
const spaceFile = join(spaceDir, 's p.txt')
mkdirSync(spaceDir, { recursive: true })
writeFileSync(spaceFile, 'SPACE SECRET\n')

const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-file-read-db-')))
const makeDir = (name) => {
  const dir = join(tempRoot, name)
  mkdirSync(dir, { recursive: true })
  return dir
}
const writeConnections = (dshHome, payload) => {
  const path = join(dshHome, 'state', 'db-connections', 'connections.json')
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof payload === 'string' ? payload : JSON.stringify(payload))
  return path
}

const PASSWORD_MARKERS = [
  'SQLITE_PASSWORD_DO_NOT_LEAK',
  'ANOTHER_PASSWORD',
  'ANCESTOR_PASSWORD',
  'PUBLIC_PASSWORD',
  'NORMAL_PASSWORD',
  'PGPASSWORD_DO_NOT_LEAK',
  'CREATE_PASSWORD_LEAK',
  'ODD_PASSWORD',
  'FOLDER_PASSWORD',
]

const denied = async (guard, name, args, why, markers = PASSWORD_MARKERS) => {
  const warningsBefore = guard.warnings.length
  const { decision, allowed } = await guard.decide(name, args)
  assert.equal(allowed, false, `应拒绝：${why}`)
  assert.equal(decision?.kind, 'deny', `应拒绝：${why}`)
  assert.match(decision?.reason ?? '', /dsh-file-read-blocking/, `拒绝原因提到插件：${why}`)
  const serialized = JSON.stringify(decision)
  for (const marker of markers) {
    assert.equal(serialized.includes(marker), false, `拒绝原因不泄漏密码（${marker}）：${why}`)
    for (const warning of guard.warnings.slice(warningsBefore)) {
      assert.equal(warning.includes(marker), false, `日志不泄漏密码（${marker}）：${why}`)
    }
  }
  return decision
}
const allowed = async (guard, name, args, why) => {
  const { allowed: ok } = await guard.decide(name, args)
  assert.equal(ok, true, `应放行：${why}`)
}

const ID_TOOLS = [
  'db_connection_test',
  'db_list_databases',
  'db_list_tables',
  'db_describe_table',
  'db_schema_context',
  'db_query',
  'db_execute',
  'db_mongo_write',
  'db_redis_scan',
  'db_redis_get',
  'db_redis_command',
]

async function withEnv(vars, fn) {
  const previous = {}
  for (const [key, value] of Object.entries(vars)) {
    previous[key] = process.env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const relSecret = relative(process.cwd(), ws.secret)
// 同一个目标、但把最后一段拆成 `/./file`，避免命中「绝对路径字面量」而绕过 host 解析。
const relSecretDotted = relSecret.replace(/([^/]+)$/, './$1')
assert.ok(relSecretDotted.includes('/./'), '构造带 /./ 的相对路径')
assert.notEqual(relSecretDotted, relSecret, '构造带 /./ 的相对路径')

const baseGuard = createHarness({
  config: { paths: [ws.secret, ws.secretDir, spaceFile] },
  cwd: ws.root,
})
const folderGuard = createHarness({
  config: {
    folders: [{ root: ws.repo, names: ['tmp'], listing: 'allow' }],
    grepAncestor: 'deny',
  },
  cwd: ws.root,
})

const tempHome = makeDir('home-main')
const dshMain = join(tempHome, 'dsh-main')
writeConnections(dshMain, {
  connections: [
    { id: 'sqlite-secret', type: 'sqlite', host: ws.secret, password: 'SQLITE_PASSWORD_DO_NOT_LEAK' },
    { id: 'sqlite-secret-dir', type: 'sqlite', host: ws.secretDir, password: 'ANOTHER_PASSWORD' },
    { id: 'sqlite-ancestor', type: 'sqlite', host: ws.root, password: 'ANCESTOR_PASSWORD' },
    { id: 'sqlite-public', type: 'sqlite', host: join(ws.root, 'public.db'), password: 'PUBLIC_PASSWORD' },
    { id: 'pg-public', type: 'postgres', host: 'localhost', password: 'PGPASSWORD_DO_NOT_LEAK' },
    { id: 'sqlite-no-host', type: 'sqlite' },
    { id: 'no-type-secret', host: ws.secret, password: 'NORMAL_PASSWORD' },
  ],
})

// ---- 带 id 的 11 个工具：临时 DSH_HOME 命中受保护 sqlite host ----
await withEnv({ DSH_HOME: dshMain, HOME: tempHome }, async () => {
  for (const name of ID_TOOLS) {
    await denied(baseGuard, name, { id: 'sqlite-secret' }, `${name} 按 id 命中受保护 sqlite host`)
  }
  await denied(baseGuard, 'db_query', { id: 'sqlite-secret-dir', sql: 'SELECT 1' }, 'id 指向受保护目录')
  await denied(baseGuard, 'db_query', { id: 'sqlite-ancestor', sql: 'SELECT 1' }, 'id 指向已存在目录祖先')
  await allowed(baseGuard, 'db_query', { id: 'no-type-secret', sql: 'SELECT 1' }, '记录缺 type 不按 sqlite 处理')
  await allowed(baseGuard, 'db_query', { id: 'sqlite-public', sql: 'SELECT 1' }, 'id 指向普通 sqlite 文件')
  await allowed(baseGuard, 'db_connection_test', { id: 'sqlite-no-host' }, '记录缺 host 跳过')
  await allowed(baseGuard, 'db_query', { id: 'pg-public', sql: 'SELECT 1' }, '非 sqlite 连接放行')
  await allowed(baseGuard, 'db_connection_test', { id: 'missing-id' }, '未知 id 放行')
  await allowed(baseGuard, 'db_query', { id: 42, sql: 'SELECT 1' }, '非字符串 id 放行')
  await allowed(baseGuard, 'db_query', { sql: 'SELECT 1' }, '无 id 且 sql 无关')

  // ---- create / update：host ----
  await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.secret, password: 'CREATE_PASSWORD_LEAK' }, 'create sqlite host 绝对路径')
  await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: relSecret }, 'create sqlite host 相对 process.cwd()')
  await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.secretDir }, 'create sqlite host 受保护目录')
  await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.root }, 'create sqlite host 已存在目录祖先')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', host: 'secret.txt' }, 'sqlite host 相对路径不按会话 cwd 解析')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.publicFile }, 'sqlite host 指向普通文件')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.root + '/unprotected.db' }, 'sqlite host 指向祖先目录下的新文件')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', host: join(ws.root, 'public.db') }, 'sqlite host 指向普通新文件')
  await allowed(baseGuard, 'db_connection_create', { type: 'postgres', host: 'localhost' }, 'create postgres host localhost')
  await denied(baseGuard, 'db_connection_create', { type: 'postgres', host: ws.secret }, 'create postgres host 含受保护字面量')
  await allowed(baseGuard, 'db_connection_create', { host: 'localhost' }, 'host 无 type 且不像路径时放行')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', host: 123 }, '非字符串 host 跳过')

  await denied(baseGuard, 'db_connection_update', { id: 'sqlite-secret', type: 'sqlite', host: ws.secret }, 'update host 命中受保护')
  await denied(baseGuard, 'db_connection_update', { id: 'sqlite-secret', host: ws.secret }, 'update 缺 type 时从记录取 sqlite')
  await denied(baseGuard, 'db_connection_update', { id: 'pg-public', type: 'sqlite', host: relSecretDotted }, 'update 显式 type 覆盖记录类型')
  await allowed(baseGuard, 'db_connection_update', { id: 'pg-public', host: relSecretDotted }, 'update 按记录非 sqlite 类型放行相对路径')
  await allowed(baseGuard, 'db_connection_update', { id: 'sqlite-public', type: 'sqlite', host: join(ws.root, 'public.db') }, 'update 普通 sqlite host')

  // ---- create / update：url ----
  await denied(baseGuard, 'db_connection_create', { type: 'postgres', url: pathToFileURL(ws.secret).href }, 'create url file:// 命中')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', url: `sqlite://${join(ws.root, 'public.db')}` }, 'create url sqlite 普通路径')
  await denied(baseGuard, 'db_connection_create', { type: 'postgres', url: pathToFileURL(spaceFile).href }, 'create url file:// 含百分号编码')
  await denied(baseGuard, 'db_connection_update', { id: 'pg-public', url: `postgres://user@localhost/db?x=${ws.secret}` }, 'update url 含受保护字面量')
  await allowed(baseGuard, 'db_connection_update', { id: 'pg-public', url: 'postgres://user@localhost/db' }, 'update url 普通 postgres')
  await allowed(baseGuard, 'db_connection_create', { type: 'sqlite', url: 'file:///nonexistent/plain.db' }, 'url file:// 普通路径')
  await allowed(baseGuard, 'db_connection_create', { type: 'postgres', url: 'file://%ZZ/bad' }, '非法 file URL 不崩溃')

  // ---- sql 字面量（含 ATTACH / file URL / 百分号编码 / 嵌套） ----
  await denied(baseGuard, 'db_query', { id: 'sqlite-public', sql: `ATTACH DATABASE '${ws.secret}' AS x` }, 'sql ATTACH 绝对路径')
  await denied(baseGuard, 'db_query', { sql: `ATTACH DATABASE '${ws.secret}' AS x` }, '无 id 的 db_query sql ATTACH')
  await denied(baseGuard, 'db_execute', { id: 'sqlite-public', statements: [{ sql: `SELECT '${ws.secret}'` }] }, '嵌套 sql 字面量')
  await denied(baseGuard, 'db_mongo_write', { id: 'sqlite-public', payload: { SQL: `SELECT '${ws.secret}'` } }, '嵌套大写 SQL 字面量')
  await denied(baseGuard, 'db_redis_command', { id: 'sqlite-public', sql: `ATTACH '${pathToFileURL(ws.secret).href}' AS x` }, 'sql file URL 字面量')
  await denied(baseGuard, 'db_query', { sql: `ATTACH '${encodeURIComponent(spaceFile)}' AS x` }, 'sql 百分号编码字面量')
  await denied(baseGuard, 'db_query', { sql: `ATTACH '${spaceFile.replaceAll(' ', '%20')}' AS x` }, 'sql 空格百分号字面量')
  await allowed(baseGuard, 'db_query', { id: 'sqlite-public', sql: 'SELECT 1' }, 'sql 无关')

  // ---- folder 规则下的 sqlite host：根内普通文件放行，目录祖先 / 受保护目录拒绝 ----
  const dshFolder = join(tempHome, 'dsh-folder')
  writeConnections(dshFolder, {
    connections: [
      { id: 'folder-normal', type: 'sqlite', host: ws.repoNormal, password: 'FOLDER_PASSWORD' },
      { id: 'folder-dir', type: 'sqlite', host: ws.repoSub, password: 'FOLDER_PASSWORD' },
      { id: 'folder-tmp', type: 'sqlite', host: ws.repoTmp, password: 'FOLDER_PASSWORD' },
    ],
  })
  await withEnv({ DSH_HOME: dshFolder, HOME: tempHome }, async () => {
    await allowed(folderGuard, 'db_query', { id: 'folder-normal', sql: 'SELECT 1' }, 'folder 根内普通文件 host 放行')
    await denied(folderGuard, 'db_query', { id: 'folder-dir', sql: 'SELECT 1' }, 'folder 内目录祖先 host 拒绝')
    await denied(folderGuard, 'db_query', { id: 'folder-tmp', sql: 'SELECT 1' }, 'folder 受保护目录 host 拒绝')
    await allowed(folderGuard, 'db_connection_create', { type: 'sqlite', host: ws.repoNormal }, 'create host folder 根内普通文件放行')
    await denied(folderGuard, 'db_connection_create', { type: 'sqlite', host: ws.repoSub }, 'create host folder 内目录祖先拒绝')
    await denied(folderGuard, 'db_connection_create', { type: 'sqlite', host: ws.repoTmp }, 'create host folder 受保护目录拒绝')
  })
})

// ---- `~` host 展开：临时 HOME 下的受保护文件 ----
{
  const tempHomeTilde = makeDir('home-tilde')
  const homeSecret = join(tempHomeTilde, 'secret-in-home.txt')
  writeFileSync(homeSecret, 'HOME SECRET\n')
  const homeGuard = createHarness({ config: { paths: [homeSecret] }, cwd: ws.root })
  await withEnv({ HOME: tempHomeTilde, DSH_HOME: dshMain }, async () => {
    await denied(homeGuard, 'db_connection_create', { type: 'sqlite', host: '~/secret-in-home.txt' }, 'create host ~ 展开命中')
    await denied(homeGuard, 'db_connection_update', { id: 'sqlite-public', type: 'sqlite', host: '~/./secret-in-home.txt' }, 'update host ~/./ 展开命中')
    await allowed(homeGuard, 'db_connection_create', { type: 'sqlite', host: '~/missing.db' }, 'create host ~ 指向普通路径')
  })
}

// ---- 状态文件缺失 / 损坏 / 结构异常：跳过 id 查找但仍检查 host 与 sql，不抛错 ----
{
  const dshMissing = makeDir('dsh-missing')
  await withEnv({ DSH_HOME: dshMissing, HOME: tempHome }, async () => {
    await allowed(baseGuard, 'db_connection_test', { id: 'sqlite-secret' }, '状态文件缺失：跳过 id 查找')
    await denied(baseGuard, 'db_query', { id: 'sqlite-secret', sql: `ATTACH '${ws.secret}' AS x` }, '状态文件缺失：仍检查 sql')
    await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.secret }, '状态文件缺失：仍检查 create host')
  })

  const dshCorrupt = makeDir('dsh-corrupt')
  writeConnections(dshCorrupt, '{ this is not json')
  await withEnv({ DSH_HOME: dshCorrupt, HOME: tempHome }, async () => {
    await allowed(baseGuard, 'db_connection_test', { id: 'sqlite-secret' }, '状态文件损坏：跳过 id 查找')
    await denied(baseGuard, 'db_query', { sql: `SELECT '${ws.secret}'` }, '状态文件损坏：仍检查 sql')
    await denied(baseGuard, 'db_connection_create', { type: 'sqlite', host: ws.secret }, '状态文件损坏：仍检查 host')
  })

  const dshOdd = makeDir('dsh-odd')
  writeConnections(dshOdd, { connections: 'not-an-array' })
  await withEnv({ DSH_HOME: dshOdd, HOME: tempHome }, async () => {
    await allowed(baseGuard, 'db_connection_test', { id: 'sqlite-secret' }, 'connections 非数组：跳过')
  })
  writeConnections(dshOdd, [])
  await withEnv({ DSH_HOME: dshOdd, HOME: tempHome }, async () => {
    await allowed(baseGuard, 'db_connection_test', { id: 'sqlite-secret' }, '根不是对象：跳过')
  })
  writeConnections(dshOdd, {
    connections: [
      null,
      42,
      'text',
      { id: 'no-host', type: 'sqlite' },
      { id: 7, type: 'sqlite', host: ws.secret },
      { id: 'odd-secret', type: 'sqlite', host: ws.secret, password: 'ODD_PASSWORD' },
    ],
  })
  await withEnv({ DSH_HOME: dshOdd, HOME: tempHome }, async () => {
    await allowed(baseGuard, 'db_connection_test', { id: 'no-host' }, '异常数组元素跳过，缺 host 记录跳过')
    await allowed(baseGuard, 'db_connection_test', { id: 'not-an-id' }, '未命中 id 放行')
    await denied(baseGuard, 'db_query', { id: 'odd-secret', sql: 'SELECT 1' }, '数组里的合法记录仍生效')
  })
}

// ---- $DSH_HOME 优先级 / 空值回退 ~/.dsh / `~` 展开 ----
{
  const fallbackHome = makeDir('home-fallback')
  const fallbackDsh = join(fallbackHome, '.dsh')
  writeConnections(fallbackDsh, {
    connections: [
      { id: 'fallback-secret', type: 'sqlite', host: ws.secret, password: 'NORMAL_PASSWORD' },
      { id: 'only-in-home', type: 'sqlite', host: ws.secret },
    ],
  })
  for (const dshHome of [undefined, '', '   ']) {
    await withEnv({ HOME: fallbackHome, DSH_HOME: dshHome }, async () => {
      await denied(baseGuard, 'db_connection_test', { id: 'fallback-secret' }, `DSH_HOME=${JSON.stringify(dshHome)} 回退 ~/.dsh`)
    })
  }

  const priorityHome = makeDir('home-priority')
  const priorityDsh = join(priorityHome, 'dsh-only')
  writeConnections(priorityDsh, {
    connections: [{ id: 'only-in-dsh', type: 'sqlite', host: ws.secret }],
  })
  await withEnv({ HOME: fallbackHome, DSH_HOME: priorityDsh }, async () => {
    await denied(baseGuard, 'db_connection_test', { id: 'only-in-dsh' }, 'DSH_HOME 指向的连接被访问')
    await allowed(baseGuard, 'db_connection_test', { id: 'only-in-home' }, 'DSH_HOME 优先：不回退到 ~/.dsh')
  })

  const tildeHome = makeDir('home-dsh-tilde')
  writeConnections(join(tildeHome, 'alt-dsh'), {
    connections: [{ id: 'tilde-dsh-secret', type: 'sqlite', host: ws.secret }],
  })
  await withEnv({ HOME: tildeHome, DSH_HOME: '~/alt-dsh' }, async () => {
    await denied(baseGuard, 'db_connection_test', { id: 'tilde-dsh-secret' }, 'DSH_HOME 的 ~ 展开')
  })
}

// ---- 真实 ~/.dsh 未被触碰、环境变量已还原 ----
assert.deepEqual(snapshot(realConnections), realBefore, '真实 ~/.dsh 连接状态文件未被触碰')
assert.equal(process.env.HOME, originalHome, 'HOME 已还原')
assert.equal(process.env.DSH_HOME, originalDshHome, 'DSH_HOME 已还原')
assert.ok(!dshMain.startsWith(join(realHome, '.dsh')), '测试用的 DSH_HOME 不在真实 ~/.dsh 下')

console.log('db-tools.test: ok')
